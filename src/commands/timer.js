import { SlashCommandBuilder, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder } from 'discord.js';
import { startTimer, stopTimer, getTimerStatus, adjustTimerDuration, disableTimerAutostop, pauseTimer, resumeTimer, clampTimerDuration, canControlTimerPauseStop, formatDurationHuman, formatMinutesHuman, canSetTimerTitle, setTimerTitle } from '../utils/timerManager.js';
import { timerScrubber, startScrubber } from '../utils/timeProgress.js';
import { loadGuildConfig, isAdmin, getAutoDetectMode, getEpisodeBufferMinutes } from '../utils/guildConfig.js';
import { searchMovies, searchTVShows, getMovieDetails, getTVShowDetails, getMovieAlternativeTitles, getTVAlternativeTitles, getSeasonDetails, sumEpisodeRuntimes, getPosterUrl, getBackdropUrl } from '../services/tmdbService.js';
import { searchBoardGames, getBoardGameDetails } from '../services/bggService.js';
import { hybridSearch, pickLandslideWinner, pickExactTitleMatch } from '../services/aiService.js';
import { parseEpisodeRange, parseEventEpisodeRange, stripTrailingYear } from '../utils/episodeRangeParser.js';
import { findEventForChannel, searchEventTitle, formatRuntime } from '../utils/scheduledEventLookup.js';
import { searchWatchTitle } from '../utils/watchTitle.js';
import { stashSelection } from '../utils/pendingSelections.js';
import { closeForTimer } from '../utils/readyCheckManager.js';

/**
 * Resolve a multi-episode watch-party duration for a known show: fetch the
 * season, sum episode runtimes across the requested range, and add the
 * standard 10-minute buffer. Returns null when the season/range can't be
 * resolved (caller should treat this the same as "no runtime found").
 * @param {number} showId - TMDB TV show ID
 * @param {{season: number, episodeStart: number, episodeEnd: number, showName: string}} episodeRange
 * @returns {Promise<{duration: number, breakdown: {showName: string, season: number, episodeCount: number, episodes: Array, totalRuntime: number, duration: number}}|null>}
 */
export async function resolveEpisodeRangeDuration(showId, episodeRange, bufferPerEpisode = 5) {
  const [seasonDetails, showDetails] = await Promise.all([
    getSeasonDetails(showId, episodeRange.season),
    getTVShowDetails(showId).catch(() => null),
  ]);

  if (!seasonDetails) return null;

  const fallbackRuntime = showDetails?.episode_run_time?.[0] || null;
  const summed = sumEpisodeRuntimes(seasonDetails, episodeRange.episodeStart, episodeRange.episodeEnd, fallbackRuntime);
  if (!summed) return null;

  // The buffer scales with episode count rather than being a flat +10. TMDB
  // reports ad-free runtimes, so a 25-minute episode on Tubi or Pluto really
  // runs 33-35 — and a flat buffer left a four-episode party ~20 minutes
  // short, which is exactly when a timer dies mid-watch. Floored at 10 so a
  // single episode keeps its original allowance.
  const buffer = Math.max(10, summed.episodeCount * bufferPerEpisode);
  const duration = summed.totalRuntime + buffer;
  console.log(`[Timer] ✅ Auto-detected episode-range duration: ${summed.episodeCount} episodes = ${summed.totalRuntime}min + ${buffer}min buffer = ${duration}min`);

  return {
    duration,
    breakdown: {
      showId,
      buffer,
      showName: showDetails?.name || episodeRange.showName,
      season: episodeRange.season,
      episodeCount: summed.episodeCount,
      episodes: summed.breakdown,
      totalRuntime: summed.totalRuntime,
      duration,
    },
  };
}

/**
 * Build the ephemeral breakdown message shown when a timer's duration came
 * from summing a multi-episode range, so the user can sanity-check the
 * total rather than just seeing an opaque final number.
 */
export function buildEpisodeRangeBreakdownMessage(breakdown) {
  const episodeLines = breakdown.episodes
    .map(ep => `  E${ep.episodeNumber}: ${ep.runtime != null ? `${ep.estimated ? '~' : ''}${ep.runtime} min${ep.estimated ? ' (estimated)' : ''}` : 'unknown'}`)
    .join('\n');

  const avgRuntime = Math.round(breakdown.totalRuntime / breakdown.episodeCount);

  return (
    `📺 **${breakdown.showName}** — Season ${breakdown.season}, Episodes ${breakdown.episodes[0].episodeNumber}-${breakdown.episodes[breakdown.episodes.length - 1].episodeNumber} (${breakdown.episodeCount} episodes)\n` +
    `${episodeLines}\n` +
    `${'─'.repeat(14)}\n` +
    `${breakdown.episodeCount} episodes, ~${avgRuntime} min each = ${breakdown.totalRuntime} min + ${breakdown.buffer ?? 10} min buffer = ${breakdown.duration} min`
  );
}

/**
 * The two-button screen shown when an auto-detected title matched several
 * things and we can't tell which is right.
 *
 * The alternative — dropping someone into a 25-option list the moment they
 * try to start a watch party — is what drove people to a different bot. A
 * plain either/or reads in a glance: look it up, or just start. Both are one
 * click, and "Start Now" is never more than that one click away.
 *
 * Callers must pass a `label`, since the "Look Up Title" button recovers it
 * from this embed's title (see buttonHandler's timer_lookup_ handler).
 *
 * @param {string} label - the auto-detected title
 * @param {number} matchCount - how many candidates the search returned
 * @param {string} theme - 'modern' or 'classic'
 * @param {object} [episodeRange]
 * @param {object} [guildConfig] - for what Start Now really does: the
 *   server's fallback limit, or no limit at all
 */
export function buildAmbiguousTitlePrompt(label, matchCount, theme, episodeRange = null, guildConfig = null) {
  // A range recovered from the event's description isn't in the label, so
  // encode it in the button ids — otherwise "Look Up Title" would re-search
  // the bare show name and lose the episodes the host told us about.
  const rangeSuffix = episodeRange
    ? `_range_${episodeRange.season}_${episodeRange.episodeStart}_${episodeRange.episodeEnd}`
    : '';
  // NOTE: the title is parsed by buttonHandler.js's
  // /Start the timer for "(.+)"/ regex to recover the label — change the
  // two together or the buttons lose track of what's playing.
  const embed = new EmbedBuilder()
    .setColor(0x0099FF)
    .setTitle(`🎬 Start the timer for "${label}"?`)
    .setDescription(
      `**Start Now** begins the countdown right away. ${startNowLimitNote(guildConfig)}\n\n` +
      `**Look Up Title** finds it on TMDB so the timer can stop on its own when the movie ends ` +
      `(${matchCount} possible matches to choose from).`
    )
    .setFooter({ text: 'Auto-detected from this channel\'s scheduled event' });

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`timer_start_now_${theme}${rangeSuffix}`)
      .setLabel('▶️ Start Now')
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(`timer_lookup_${theme}${rangeSuffix}`)
      .setLabel('🔎 Look Up Title')
      .setStyle(ButtonStyle.Secondary)
  );

  return { embeds: [embed], components: [row] };
}

/**
 * What happens to a timer started with no duration, as Start Now starts one.
 * It used to say "the timer runs until someone stops it", but such a timer
 * gets the server's fallback duration (startTimerCountdown) unless the
 * server made no-duration timers unlimited.
 */
function startNowLimitNote(guildConfig) {
  if (guildConfig?.maxTimerDurationUnlimited === true) {
    return 'With no runtime to go on, the timer runs until someone stops it.';
  }
  const minutes = guildConfig?.maxTimerDurationMinutes || 360; // as startTimerCountdown
  return `With no runtime to go on, it stops on its own after ${minutes} minutes (this server's limit for a timer with no set length), with a warning first that lets you extend it.`;
}

/**
 * The "just start it" escape hatch offered in every /timer start picker.
 *
 * Deliberately built as the FIRST option everywhere rather than appended
 * last: people starting a watch party want the timer running, not a TMDB
 * disambiguation quiz, and burying this under up to 24 results was pushing
 * them to other bots instead. The wording spells out what it does, since a
 * first-time user has no idea what "title selection" was going to buy them.
 *
 * The `value` shape is load-bearing — selectHandler.js reads `parts[1]` for
 * the 'skip' marker and the last segment as the theme. Don't add segments.
 *
 * @param {string} theme - 'modern' or 'classic'
 */
export function buildSkipOption(theme) {
  return {
    label: '▶️ Start Timer Without Title Selection',
    description: 'Skip the lookup — just start the timer now (runs until stopped)',
    value: `timer_skip_${theme}`,
  };
}

/**
 * Runs episode-range detection + the generic movie/TV/board-game search
 * against `label`, then either starts the timer directly (landslide/single
 * match, or nothing found) or shows a picker and returns, awaiting a user
 * choice. Shared by the initial `/timer start` invocation and by the
 * "Search" retry flow (a modal lets a user whose auto-detected watch-party
 * title didn't match anything type a corrected title, which re-enters here
 * exactly like a fresh label would).
 *
 * `wasAutoDetected` controls whether pickers/zero-results screens offer the
 * "🔎 Search" recovery option — only relevant when the label came from
 * watch-party auto-detection, since a manually-typed label that doesn't
 * match anything already has an obvious fix (the user can just re-run the
 * command), unlike an auto-detected title the user never typed themselves.
 *
 * @param {import('discord.js').Interaction} interaction - the original slash
 *   command interaction (deferred) on first entry, or a modal-submit
 *   interaction (deferred) on a "Search" retry round. Only `.editReply()`/
 *   `.followUp()` are used — the caller must have already deferred/replied.
 * @param {object} params
 * @param {string} params.channelId
 * @param {string} params.userId
 * @param {string} params.username
 * @param {string} params.label
 * @param {string} params.theme
 * @param {object} params.guildConfig
 * @param {boolean} params.wasAutoDetected
 */
export async function runTitleSearchAndDecide(interaction, { channelId, userId, username, label, theme, guildConfig, wasAutoDetected, detectedRange = null, autoDetectMode = 'ask' }) {
  // In 'ask' mode an auto-detected title that can't be pinned down gets a
  // two-button choice rather than a picker. Only auto-detected titles: a
  // label someone typed is a deliberate request to search, so it still goes
  // straight to the list of matches.
  const promptWhenAmbiguous = wasAutoDetected && autoDetectMode === 'ask';
  let duration = null;
  let noRuntimeFound = false;
  // Set when a title was matched but yields no usable duration (a TV show
  // with no episode count). Unlike noRuntimeFound, this must NOT trigger the
  // "couldn't find a match" correction screen — we found it fine.
  let matchedWithoutDuration = false;
  let episodeRangeBreakdown = null;
  let media = null; // what we resolved the timer to, for the watch log at stop time

  function buildSearchRow(selectMenu) {
    const row = new ActionRowBuilder().addComponents(selectMenu);
    const components = [row];
    if (wasAutoDetected) {
      const searchButton = new ButtonBuilder()
        .setCustomId(`timer_retype_${theme}`)
        .setLabel('🔎 Search')
        .setStyle(ButtonStyle.Primary);
      components.push(new ActionRowBuilder().addComponents(searchButton));
    }
    return components;
  }

  // Episode-range detection: a label like "Tales from the Crypt - S5: E5 -
  // E8" means a single watch party spanning multiple episodes. Detected
  // BEFORE the general movie/TV/boardgame search below, since searching
  // for the raw, unparsed label (range notation and all) would rarely
  // match well against the show name alone.
  // A range the caller already resolved (from a scheduled event's name AND
  // description) wins — parseEpisodeRange can only see the label, so it
  // would miss a range that lived in the event's description.
  const episodeRange = detectedRange || (!duration && label ? parseEpisodeRange(label) : null);

  if (episodeRange) {
    console.log(`[Timer] Detected episode range in "${label}": S${episodeRange.season} E${episodeRange.episodeStart}-E${episodeRange.episodeEnd} (show: "${episodeRange.showName}")`);
    try {
      const showResults = await hybridSearch(episodeRange.showName, searchTVShows, 'tv', getTVAlternativeTitles);
      const landslideShow = showResults.length > 1 ? pickLandslideWinner(showResults, episodeRange.showName) : null;

      if (!showResults || showResults.length === 0) {
        console.log(`[Timer] No show found for "${episodeRange.showName}", continuing without duration`);
        noRuntimeFound = true;
      } else if (showResults.length === 1 || landslideShow) {
        const show = landslideShow || showResults[0];
        media = {
          tmdbId: show.id,
          type: 'tv',
          episodeRange: {
            season: episodeRange.season,
            episodeStart: episodeRange.episodeStart,
            episodeEnd: episodeRange.episodeEnd,
          },
        };
        const result = await resolveEpisodeRangeDuration(show.id, episodeRange, getEpisodeBufferMinutes(guildConfig));
        if (result) {
          duration = result.duration;
          episodeRangeBreakdown = result.breakdown;
        } else {
          noRuntimeFound = true;
        }
      } else {
        // Multiple shows matched the name (e.g. same-titled show across
        // different years) - show a picker carrying the range through.
        if (promptWhenAmbiguous) {
          console.log(`[Timer] Found ${showResults.length} shows matching "${episodeRange.showName}" — offering start/look-up instead of a picker`);
          await interaction.editReply(buildAmbiguousTitlePrompt(label, showResults.length, theme, episodeRange, guildConfig));
          return;
        }

        console.log(`[Timer] Found ${showResults.length} shows matching "${episodeRange.showName}", showing selection menu`);

        // Skip option first, real results after — capped at 24 so the total
        // stays within Discord's 25-option limit.
        const options = [
          buildSkipOption(theme),
          ...showResults.slice(0, 24).map((result) => {
            const title = result.name;
            const year = result.first_air_date;
            const yearStr = year ? ` (${year.split('-')[0]})` : '';
            const overview = result.overview ? result.overview.substring(0, 97) + '...' : 'No description';

            return {
              label: `${title}${yearStr}`.substring(0, 100),
              description: overview.substring(0, 100),
              value: `timer_tv_${result.id}_${theme}_range_${episodeRange.season}_${episodeRange.episodeStart}_${episodeRange.episodeEnd}`,
            };
          }),
        ];

        const selectMenu = new StringSelectMenuBuilder()
          .setCustomId('timer_select_runtime')
          .setPlaceholder('Start now, or pick the correct show')
          .addOptions(options);

        // NOTE: this title is parsed by selectHandler.js's
        // /Confirm Show for "(.+?)" \(S\d+/ regex to recover the show name —
        // change the two together or the range picker loses its label.
        const embed = new EmbedBuilder()
          .setColor(0x0099FF)
          .setTitle(`🎬 Confirm Show for "${episodeRange.showName}" (S${episodeRange.season} E${episodeRange.episodeStart}-E${episodeRange.episodeEnd})`)
          .setDescription(
            `**Just want to start?** Pick the first option — the timer starts right away.\n\n` +
            `Or select the correct show below to sum episodes ${episodeRange.episodeStart}-${episodeRange.episodeEnd} and set the duration automatically ` +
            `(${showResults.length} possible matches).` +
            (wasAutoDetected ? `\n\nClick **Search** to look up a different title.` : '')
          )
          .setFooter({ text: 'Select from the menu below' });

        await interaction.editReply({ embeds: [embed], components: buildSearchRow(selectMenu) });
        return;
      }
    } catch (error) {
      console.error('[Timer] Error detecting episode range runtime:', error);
    }
  }

  // Auto-detect runtime if duration not provided and we have a label
  // (runs for both manually-typed and auto-detected labels). Skipped when
  // an episode range was already detected above (whether it resolved a
  // duration or not) — the range branch already searched TV shows for
  // this label, so falling through to search the raw range-containing
  // string here would rarely help and just adds latency.
  if (!duration && label && !episodeRange) {
    // Hosts disambiguate event names with a year ("The Covenant (2006)"),
    // but TMDB matches that literally and returns nothing — which sent the
    // user to a "couldn't find a match" screen for a title the bot could
    // have found. Search without it; the timer keeps the name as written.
    const { title: searchLabel, year: searchYear } = stripTrailingYear(label);
    if (searchLabel !== label) {
      console.log(`[Timer] Searching for "${searchLabel}" (dropped the year from "${label}")`);
    }
    console.log(`[Timer] Attempting to detect runtime for: "${searchLabel}"`);
    try {
      // Search for the movie/TV show/board game. Movie/TV searches go
      // through hybridSearch for semantic ranking (enabling the landslide
      // check below); board games have no embedding support, so they stay
      // on a plain keyword search.
      const [movieResults, tvResults, boardGameResults] = await Promise.all([
        hybridSearch(searchLabel, searchMovies, 'movie', getMovieAlternativeTitles).catch(() => []),
        hybridSearch(searchLabel, searchTVShows, 'tv', getTVAlternativeTitles).catch(() => []),
        searchBoardGames(searchLabel).catch(() => []),
      ]);

      // Check each type independently for a landslide winner — never
      // comparing a movie's semantic score against a TV show's, since
      // they were ranked against different candidate pools. If exactly
      // one type has a landslide winner and the other types have no
      // results at all, auto-select it without merging/showing a picker.
      const movieLandslide = movieResults.length > 1 ? pickLandslideWinner(movieResults, searchLabel, searchYear) : (movieResults.length === 1 ? movieResults[0] : null);
      const tvLandslide = tvResults.length > 1 ? pickLandslideWinner(tvResults, searchLabel, searchYear) : (tvResults.length === 1 ? tvResults[0] : null);
      const otherTypesEmpty = {
        movie: tvResults.length === 0 && (boardGameResults || []).length === 0,
        tv: movieResults.length === 0 && (boardGameResults || []).length === 0,
      };

      let soloWinner = null;
      let soloWinnerType = null;

      // An exact title match settles it outright, whatever the other types
      // returned. The landslide path below additionally requires every OTHER
      // type to come back empty — a sensible guard for a fuzzy score, but far
      // too strict for a literal match: "The Covenant" matched a film exactly
      // and still showed a 21-option picker, because some unrelated TV show
      // also matched the words.
      const exactMovie = pickExactTitleMatch(movieResults, searchLabel, searchYear);
      const exactTV = pickExactTitleMatch(tvResults, searchLabel, searchYear);

      if (exactMovie && !exactTV) {
        soloWinner = exactMovie;
        soloWinnerType = 'movie';
      } else if (exactTV && !exactMovie) {
        soloWinner = exactTV;
        soloWinnerType = 'tv';
      } else if (exactMovie && exactTV && searchYear) {
        // Both a film and a show carry this exact title, but the host wrote a
        // year — whichever was released that year is the one they meant.
        const yearOf = r => String(r.release_date || r.first_air_date || '').slice(0, 4);
        const movieMatchesYear = yearOf(exactMovie) === String(searchYear);
        const tvMatchesYear = yearOf(exactTV) === String(searchYear);

        if (movieMatchesYear && !tvMatchesYear) {
          soloWinner = exactMovie;
          soloWinnerType = 'movie';
        } else if (tvMatchesYear && !movieMatchesYear) {
          soloWinner = exactTV;
          soloWinnerType = 'tv';
        }
      }

      if (!soloWinner && movieLandslide && otherTypesEmpty.movie) {
        soloWinner = movieLandslide;
        soloWinnerType = 'movie';
      } else if (tvLandslide && otherTypesEmpty.tv) {
        soloWinner = tvLandslide;
        soloWinnerType = 'tv';
      }

      const allResults = [
        ...(movieResults || []).slice(0, 8).map(r => ({ ...r, type: 'movie' })),
        ...(tvResults || []).slice(0, 8).map(r => ({ ...r, type: 'tv' })),
        ...(boardGameResults || []).slice(0, 8).map(r => ({ ...r, type: 'boardgame' })),
      ];

      if (allResults.length === 0) {
        console.log(`[Timer] No results found for "${label}", continuing without duration`);
        noRuntimeFound = true;
      } else if (allResults.length === 1 || soloWinner) {
        // Either only one result overall, or one type produced a decisive
        // landslide winner with nothing competitive in the other types.
        const result = soloWinner ? { ...soloWinner, type: soloWinnerType } : allResults[0];
        console.log(`[Timer] Found single ${result.type} match: ${result.title || result.name}`);
        media = { tmdbId: result.id, type: result.type, episodeRange: null };

        let runtime = null;
        if (result.type === 'movie') {
          const details = await getMovieDetails(result.id);
          runtime = details?.runtime;
        } else if (result.type === 'tv') {
          // A TV show's episode_run_time is ONE episode (~26 min), but a
          // watch party is almost always several — so that runtime would
          // stop the timer an hour into a two-hour party. Worse, setting any
          // duration clears isFallbackDuration, which is the very flag that
          // earns a timer its "about to expire" warning and Extend button
          // (see timerScheduler.js). No duration is strictly safer: the
          // server's fallback cap still bounds it AND it gets warned.
          //
          // TV gets a real duration only from an explicit episode range,
          // where the episode count is actually known — see
          // resolveEpisodeRangeDuration.
          console.log(`[Timer] TV match "${result.name || result.title}" has no episode range — leaving duration unset`);
          runtime = null;
          // The title WAS identified — there's just no reliable duration for
          // it. Distinct from "nothing matched", which offers a correction
          // screen; re-asking about a title we successfully matched would be
          // the exact friction this whole flow is trying to remove.
          matchedWithoutDuration = true;
        } else {
          const details = await getBoardGameDetails(result.id);
          runtime = details?.playingTime ? parseInt(details.playingTime, 10) : null;
        }

        if (runtime && runtime > 0) {
          duration = runtime + 10;
          console.log(`[Timer] ✅ Auto-detected duration: ${runtime}min + 10min buffer = ${duration}min`);
        }
      } else {
        // Multiple results - show selection menu
        if (promptWhenAmbiguous) {
          console.log(`[Timer] Found ${allResults.length} results for "${label}" — offering start/look-up instead of a picker`);
          await interaction.editReply(buildAmbiguousTitlePrompt(label, allResults.length, theme, null, guildConfig));
          return;
        }

        console.log(`[Timer] Found ${allResults.length} results, showing selection menu`);

        // Skip option first, then results. The explicit 24-cap states the
        // invariant rather than leaving it to be inferred from the three
        // per-type slices above happening to sum to exactly 24.
        const options = [
          buildSkipOption(theme),
          ...allResults.slice(0, 24).map((result) => {
            const title = result.title || result.name;
            const year = result.release_date || result.first_air_date;
            const yearStr = year ? ` (${year.split('-')[0]})` : '';
            const overview = result.overview ? result.overview.substring(0, 97) + '...' : 'No description';

            return {
              label: `${title}${yearStr}`.substring(0, 100),
              description: overview.substring(0, 100),
              value: `timer_${result.type}_${result.id}_${theme}`,
            };
          }),
        ];

        const selectMenu = new StringSelectMenuBuilder()
          .setCustomId('timer_select_runtime')
          .setPlaceholder('Start now, or pick the correct title')
          .addOptions(options);

        // NOTE: this title is parsed by selectHandler.js's
        // /Confirm Title for "(.+)"/ regex to recover the label — change the
        // two together or selected timers lose their name.
        const embed = new EmbedBuilder()
          .setColor(0x0099FF)
          .setTitle(`🎬 Confirm Title for "${label}"`)
          .setDescription(
            `**Just want to start?** Pick the first option — the timer starts right away.\n\n` +
            `Or select the correct title below to set the duration automatically ` +
            `(${allResults.length} possible matches).` +
            (wasAutoDetected ? `\n\nClick **Search** to look up a different title.` : '')
          )
          .setFooter({ text: 'Select from the menu below' });

        await interaction.editReply({
          embeds: [embed],
          components: buildSearchRow(selectMenu),
        });

        // Return early - timer will start after user selects
        return;
      }
    } catch (error) {
      console.error('[Timer] Error detecting runtime:', error);
    }
  }

  if (duration) {
    duration = clampTimerDuration(duration, guildConfig);
  }

  if (episodeRangeBreakdown && episodeRangeBreakdown.episodeCount > 1) {
    await interaction.followUp({
      content: buildEpisodeRangeBreakdownMessage(episodeRangeBreakdown),
      ephemeral: true,
    });
  }

  if (noRuntimeFound && !duration) {
    if (wasAutoDetected) {
      // Auto-detected titles get a chance to be corrected instead of
      // silently starting the timer under a name the user never typed —
      // this screen doesn't exist for manually-typed labels, since a user
      // who typed a bad label themselves can just re-run the command.
      const embed = new EmbedBuilder()
        .setColor(0xFF9900)
        .setTitle(`🤔 Couldn't find a match for "${label}"`)
        .setDescription(
          `This title was auto-detected from a scheduled event in this channel, but no movie, TV show, ` +
          `or board game matched it.\n\n` +
          `**Search** for a movie or TV episode to automatically set the duration, or click **Start Timer** ` +
          `to create a timer without a duration (it will auto-stop after the server's default limit unless you set one).`
        )
        .setFooter({ text: 'Choose an option below' });

      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`timer_retype_${theme}`)
          .setLabel('🔎 Search')
          .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
          .setCustomId(`timer_skip_noauto_${theme}`)
          .setLabel('▶️ Start Timer')
          .setStyle(ButtonStyle.Secondary)
      );

      await interaction.editReply({ embeds: [embed], components: [row] });
      return;
    }

    const capNote = guildConfig?.maxTimerDurationUnlimited === true
      ? 'this timer will run until manually stopped (`/timer stop`), unless you set a duration.'
      : `this timer will auto-stop after ${guildConfig?.maxTimerDurationMinutes || 360} minutes (the server default) with a warning before it ends, unless you set a duration.`;
    await interaction.followUp({
      content: `⚠️ Couldn't find a runtime for "${label}" — ${capNote}`,
      ephemeral: true,
    });
  } else if (matchedWithoutDuration && !duration) {
    // Matched, but a TV show's single-episode runtime says nothing about how
    // long tonight's party is, so no duration was set. Say why, and how to
    // get one, rather than leaving it a mystery.
    const capNote = guildConfig?.maxTimerDurationUnlimited === true
      ? 'It will run until someone stops it.'
      : `It will auto-stop after ${guildConfig?.maxTimerDurationMinutes || 360} minutes (the server default), with a warning before it ends.`;
    await interaction.followUp({
      content:
        `📺 Started **${label}** without a duration — episode counts vary, so guessing one would likely cut the party short. ` +
        `${capNote}\n\nFor an exact duration, include the episodes (e.g. \`/timer start tv:"${label} S1: E1-E3"\`) or set one with \`/timer adjust\`.`,
      ephemeral: true,
    });
  }

  // Check if timer already exists and start countdown
  await startTimerCountdown(interaction, channelId, userId, username, label, duration, theme, guildConfig, false, media);
}

/** The media record setTimerTitle stores, from a chosen TMDB result. */
function titleMedia(type, tmdbId, episodeRange = null) {
  return {
    tmdbId,
    type,
    episodeRange: episodeRange
      ? { season: episodeRange.season, episodeStart: episodeRange.episodeStart, episodeEnd: episodeRange.episodeEnd }
      : null,
  };
}

/**
 * Movies and shows for the /timer title picker, exact title matches first.
 * "Fargo" is the case this exists for: two films and a show all carry the
 * name, and the one people mean shouldn't be buried under fuzzy hits. 24
 * leaves room for the "keep as typed" option inside Discord's 25 cap.
 */
function buildTitleCandidates(movies, shows, query) {
  const all = [
    ...movies.slice(0, 12).map(r => ({ ...r, type: 'movie' })),
    ...shows.slice(0, 12).map(r => ({ ...r, type: 'tv' })),
  ];
  const isExact = r => Boolean(pickExactTitleMatch([r], query));
  return [...all.filter(isExact), ...all.filter(r => !isExact(r))].slice(0, 24);
}

/**
 * The picker /timer title shows when a title is ambiguous.
 *
 * Values are `<nonce>_<type>_<id>` or `<nonce>_keep`; the nonce holds which
 * timer this was for, what was typed and the result labels — so the select
 * handler needs no second search and can refuse a menu left open across a
 * different timer. (Payloads never go in a customId — see CLAUDE.md.)
 */
export function buildTitlePicker(requested, candidates, { channelId, timerStartTime, episodeRange }) {
  const labels = {};
  for (const r of candidates) labels[`${r.type}_${r.id}`] = r.title || r.name;
  const nonce = stashSelection({ channelId, timerStartTime, requested, episodeRange: episodeRange || null, labels });

  const options = [
    {
      label: `Keep "${requested}" as typed`.substring(0, 100),
      description: 'Name the timer without matching it to TMDB',
      value: `${nonce}_keep`,
      emoji: '✏️',
    },
    ...candidates.map((r) => {
      const date = r.release_date || r.first_air_date;
      const yearStr = date ? ` (${date.split('-')[0]})` : '';
      const kind = r.type === 'tv' ? 'TV' : 'Movie';
      const overview = r.overview ? `${kind} · ${r.overview}` : kind;
      return {
        label: `${r.title || r.name}${yearStr}`.substring(0, 100),
        description: overview.length > 100 ? overview.substring(0, 97) + '...' : overview,
        value: `${nonce}_${r.type}_${r.id}`,
      };
    }),
  ];

  const menu = new StringSelectMenuBuilder()
    .setCustomId('timer_select_title')
    .setPlaceholder('Pick the title being watched')
    .addOptions(options);

  const embed = new EmbedBuilder()
    .setColor(0x0099FF)
    .setTitle(`🏷️ Which "${requested}"?`.substring(0, 256))
    .setDescription(
      `${candidates.length} possible match${candidates.length === 1 ? '' : 'es'}. Pick the one being watched ` +
      `so it logs to watch history correctly, or keep the title as you typed it.`
    );

  return { embeds: [embed], components: [new ActionRowBuilder().addComponents(menu)] };
}

/**
 * The duration a title implies, by the same rules /timer start uses — so the
 * two can never disagree about how long a film runs.
 *
 * TV without an episode range has no duration on purpose: one episode's
 * runtime would stop a multi-episode party an hour early (see
 * runTitleSearchAndDecide). `reason` says why when there's no duration.
 *
 * @returns {Promise<{duration: number|null, details: object|null, reason: string|null}>}
 */
async function durationForTitle(media, guildConfig) {
  if (media.type === 'movie') {
    const details = await getMovieDetails(media.tmdbId);
    const runtime = details?.runtime;
    return runtime > 0
      ? { duration: clampTimerDuration(runtime + 10, guildConfig), details, reason: null }
      : { duration: null, details, reason: 'no-runtime' };
  }

  const details = await getTVShowDetails(media.tmdbId).catch(() => null);
  if (!media.episodeRange) return { duration: null, details, reason: 'tv-no-range' };

  const result = await resolveEpisodeRangeDuration(media.tmdbId, media.episodeRange, getEpisodeBufferMinutes(guildConfig));
  return result
    ? { duration: clampTimerDuration(result.duration, guildConfig), details, reason: null }
    : { duration: null, details, reason: 'no-runtime' };
}

/**
 * The public card for a newly titled timer: what's playing, and where the
 * timer now stands. Shaped like /timer start's Now Playing card so the
 * channel sees the same thing whichever way the title arrived.
 */
function buildTitleCard(label, details, timer, backdropUrl) {
  const date = details?.release_date || details?.first_air_date;
  const year = date ? ` (${String(date).slice(0, 4)})` : '';
  const overview = details?.overview
    ? (details.overview.length > 300 ? details.overview.substring(0, 297) + '...' : details.overview)
    : '';

  // Like the start card, a fallback duration is a safety net, not a runtime
  // anyone should plan around — so no duration or countdown for it.
  const hasRealDuration = Boolean(timer?.duration) && !timer.isFallbackDuration;
  const fields = [];
  if (hasRealDuration) fields.push({ name: 'Duration', value: formatMinutesHuman(timer.duration), inline: true });
  if (timer) fields.push({ name: 'Elapsed', value: timer.elapsedFormatted, inline: true });
  if (hasRealDuration && timer.remainingFormatted) {
    fields.push({ name: 'Remaining', value: timer.remainingFormatted, inline: true });
  }
  if (hasRealDuration && timer.endTime && !timer.paused) {
    fields.push({ name: 'Ends', value: `<t:${Math.round(timer.endTime / 1000)}:t>`, inline: true });
  }

  const embed = new EmbedBuilder()
    .setColor(0x0099FF)
    .setTitle('🏷️  NOW WATCHING')
    .setDescription(`## ${label}${year}${overview ? `\n${overview}` : ''}`.substring(0, 4096))
    .setFooter({ text: hasRealDuration ? 'Timer will auto-stop when complete' : 'Use /timer stop to end the timer' });
  if (fields.length) embed.addFields(fields);
  if (backdropUrl) embed.setImage(backdropUrl);
  return embed;
}

/**
 * Set the running timer's title — and, when the title has a known runtime,
 * its duration — then tell the person and post the card. Shared by
 * /timer title and its picker (selectHandler.js).
 *
 * The runtime counts from when the timer STARTED: the timer was started when
 * playback was, so 20 minutes into a 100-minute film the new total is
 * 110 (with the usual 10-minute buffer) and about 90 remain.
 *
 * The duration changes only for someone allowed to /timer adjust (starter or
 * mod) or on a timer with nothing but a fallback duration — the title rule
 * lets anyone name an unnamed timer, but a runtime the starter set is theirs.
 */
export async function applyTimerTitle(interaction, label, media, { keptAsTyped = false } = {}) {
  const channelId = interaction.channelId;
  const before = getTimerStatus(channelId);
  setTimerTitle(channelId, label, media);

  let details = null;
  let durationNote = '';
  if (media?.tmdbId && before) {
    const guildConfig = await loadGuildConfig(interaction.guildId);
    let found = { duration: null, details: null, reason: 'no-runtime' };
    try {
      found = await durationForTitle(media, guildConfig);
    } catch (error) {
      console.error('[Timer] Title runtime lookup failed:', error.message);
    }
    details = found.details;

    const mayAdjust = before.userId === interaction.user.id
      || isAdmin(interaction.member)
      || before.isFallbackDuration === true;

    if (!found.duration) {
      durationNote = found.reason === 'tv-no-range'
        ? ' The duration is unchanged. To set one for a show, include the episodes, e.g. `S1: E1-E3`.'
        : ` TMDB has no runtime for it, so the duration is unchanged.`;
    } else if (!mayAdjust) {
      durationNote = ` The duration is unchanged. <@${before.userId}> set it; they or a moderator can change it with \`/timer adjust\`.`;
    } else {
      const result = adjustTimerDuration(channelId, found.duration, interaction.client, { realDuration: true });
      if (result?.error === 'duration_too_short') {
        durationNote = ` The timer has already run longer than its ${formatMinutesHuman(found.duration)} runtime, so the duration is unchanged.`;
      } else if (result?.success) {
        durationNote = ` Duration set to **${formatMinutesHuman(found.duration)}**, counted from when the timer started: **${result.remainingFormatted}** left.`;
      }
    }
  }

  const identified = media
    ? `Matched on TMDB, so it will log to watch history correctly.`
    : keptAsTyped
      ? `Kept as typed, without a TMDB match — double-check the watch-history entry when it stops.`
      : `Couldn't match this on TMDB — the timer is named, but double-check the watch-history entry when it stops.`;

  await interaction.editReply({
    content: `🏷️ Timer is now **${label}**. ${identified}${durationNote}`,
    embeds: [],
    components: [],
  });

  // Announce it publicly with a card: whoever fixed the title did it for
  // everyone's benefit, and the people watching should see what the timer
  // now says. A NEW message, since edits never notify; the mention is in
  // content because mentions inside an embed never ping.
  const content = `🏷️ <@${interaction.user.id}> set this timer's title to **${label}**.`;
  let embeds = [];
  try {
    const { backdropUrl } = media?.tmdbId ? await fetchTimerArt(media, details) : { backdropUrl: null };
    embeds = [buildTitleCard(label, details, getTimerStatus(channelId), backdropUrl)];
  } catch (error) {
    // The card is decoration — the title is already set; announce it plainly
    console.error('[Timer] Title card failed (posting without it):', error.message);
  }
  await interaction.channel.send({ content, embeds }).catch(() => {});
}

export const data = new SlashCommandBuilder()
  .setName('timer')
  .setDescription('Start, stop, or check a timer in this channel')
  .addSubcommand(subcommand =>
    subcommand
      .setName('start')
      .setDescription('🟢 Start a timer in this channel')
      .addStringOption(option =>
        option
          .setName('label')
          .setDescription('Optional label for the timer (e.g., "Movie night", "Break time")')
          .setRequired(false)
      )
      .addStringOption(option =>
        option
          .setName('movie')
          .setDescription('Movie title to look up and time automatically (alternative to label)')
          .setRequired(false)
      )
      .addStringOption(option =>
        option
          .setName('tv')
          .setDescription('TV show title to look up (optionally with episodes, e.g. "S5E5-E8") — alternative to label')
          .setRequired(false)
      )
      .addIntegerOption(option =>
        option
          .setName('duration')
          .setDescription('Optional duration in minutes (e.g., 120 for 2 hours)')
          .setRequired(false)
          .setMinValue(1)
          .setMaxValue(1440) // 24 hours max (real cap enforced server-side via clampTimerDuration)
      )
      .addStringOption(option =>
        option
          .setName('theme')
          .setDescription('Timer countdown theme (default: modern)')
          .setRequired(false)
          .addChoices(
            { name: 'Modern (Default)', value: 'modern' },
            { name: 'Classic', value: 'classic' }
          )
      )
  )
  // pause/resume are listed BEFORE stop deliberately. Discord renders
  // subcommands in registration order and offers no way to reorder them per
  // invocation, so this is the only lever on which one people reach for
  // first — and they were reaching for stop out of habit, then losing the
  // running total for a multi-episode party.
  .addSubcommand(subcommand =>
    subcommand
      .setName('pause')
      .setDescription('⏸️ Pause during a break — keeps the running total (use this, not stop)')
  )
  .addSubcommand(subcommand =>
    subcommand
      .setName('resume')
      .setDescription('▶️ Resume a paused timer in this channel')
  )
  .addSubcommand(subcommand =>
    subcommand
      .setName('stop')
      .setDescription('🛑 End the watch party and log it — use /timer pause for breaks')
  )
  .addSubcommand(subcommand =>
    subcommand
      .setName('status')
      .setDescription('ℹ️ Check the current timer status in this channel')
      .addBooleanOption(option =>
        option
          .setName('public')
          .setDescription('Show this to everyone in the channel (default: true — set false to keep it to yourself)')
          .setRequired(false)
      )
  )
  .addSubcommand(subcommand =>
    subcommand
      .setName('check')
      .setDescription('ℹ️ Check the current timer status in this channel (alias for status)')
      .addBooleanOption(option =>
        option
          .setName('public')
          .setDescription('Show this to everyone in the channel (default: true — set false to keep it to yourself)')
          .setRequired(false)
      )
  )
  .addSubcommand(subcommand =>
    subcommand
      .setName('remind')
      .setDescription('⏱️ Announce that the timer is about to start')
      .addStringOption(option =>
        option
          .setName('message')
          .setDescription('Optional custom message (e.g., "Everyone ready?")')
          .setRequired(false)
          .setMaxLength(200)
      )
      .addRoleOption(option =>
        option
          .setName('role')
          .setDescription('Optional role to ping')
          .setRequired(false)
      )
  )
  .addSubcommand(subcommand =>
    subcommand
      .setName('adjust')
      .setDescription('⚙️ Adjust the duration of the active timer')
      .addIntegerOption(option =>
        option
          .setName('duration')
          .setDescription('New total duration in minutes (e.g., 140 for 2h 20m)')
          .setRequired(true)
          .setMinValue(1)
          .setMaxValue(1440) // 24 hours max (real cap enforced server-side via clampTimerDuration)
      )
  )
  .addSubcommand(subcommand =>
    subcommand
      .setName('title')
      .setDescription('🏷️ Name what the running timer is for and set its duration from it')
      .addStringOption(option =>
        option
          .setName('title')
          .setDescription('Movie or show being watched (e.g. The Thing, or "Severance S2: E1-E3")')
          .setRequired(true)
          .setMaxLength(100)
      )
  )
  .addSubcommand(subcommand =>
    subcommand
      .setName('autostop')
      .setDescription('⚙️ Enable or disable auto-stop for the active timer')
      .addStringOption(option =>
        option
          .setName('autostop')
          .setDescription('Enable or disable auto-stop')
          .setRequired(true)
          .addChoices(
            { name: 'Enable', value: 'enable' },
            { name: 'Disable', value: 'disable' }
          )
      )
      .addIntegerOption(option =>
        option
          .setName('duration')
          .setDescription('Duration in minutes (required when enabling, e.g., 140 for 2h 20m)')
          .setRequired(false)
          .setMinValue(1)
          .setMaxValue(1440) // 24 hours max (real cap enforced server-side via clampTimerDuration)
      )
  );

export async function execute(interaction) {
  const subcommand = interaction.options.getSubcommand();
  const channelId = interaction.channelId;

  if (subcommand === 'start') {
    // Defer reply immediately to prevent timeout (ephemeral so selection menu is private)
    await interaction.deferReply({ ephemeral: true });
    
    let label = interaction.options.getString('label') || '';
    const movieOption = interaction.options.getString('movie') || '';
    const tvOption = interaction.options.getString('tv') || '';
    let duration = interaction.options.getInteger('duration'); // Duration in minutes
    const theme = interaction.options.getString('theme') || 'modern';
    const userId = interaction.user.id;
    const username = interaction.user.username;
    const guildConfig = await loadGuildConfig(interaction.guildId);
    let noRuntimeFound = false;
    let episodeRangeBreakdown = null; // set when duration came from summing a multi-episode range
    let wasAutoDetected = false; // set when label came from a watch-party channel's scheduled event, not typed
    let detectedRange = null; // episode range read off the scheduled event (name and/or description)
    let explicitMedia = null; // what an explicit movie:/tv: option resolved to, for the watch log
    let explicitMatchedWithoutDuration = false; // tv: matched a show, but a show has no single runtime
    const autoDetectMode = getAutoDetectMode(guildConfig);

    // At most one of label/movie/tv may be given — each is a different way
    // of saying "here's what's playing," so more than one is an ambiguous
    // request rather than something to silently prioritize.
    const providedOptionCount = [label, movieOption, tvOption].filter(Boolean).length;
    if (providedOptionCount > 1) {
      await interaction.editReply({
        content: '❌ Use only one of `label`, `movie`, or `tv` — not more than one.',
      });
      return;
    }

    const explicitType = movieOption ? 'movie' : (tvOption ? 'tv' : null);

    // Auto-detect event title if no manual label provided (skipped entirely
    // when movie/tv was given explicitly — there's no ambiguity to resolve).
    if (!label && !explicitType) {
      const watchPartyChannels = guildConfig.watchPartyChannels || [];

      console.log(`[Timer] No manual label provided. Checking for auto-detection...`);
      console.log(`[Timer] Auto-detect mode: ${autoDetectMode}`);
      console.log(`[Timer] Configured watch party channels:`, watchPartyChannels);
      console.log(`[Timer] Current channel ID: ${channelId}`);

      // Check if this channel is configured for watch party auto-detection
      if (autoDetectMode !== 'off' && watchPartyChannels.includes(channelId)) {
        console.log(`[Timer] ✅ Channel is configured for auto-detection. Fetching events...`);
        const event = await findEventForChannel(interaction.guild, channelId, {
          includeScheduled: false, // a party that hasn't started isn't what's playing
          logPrefix: 'Timer Auto-Detection',
        });
        if (event) {
          label = event.name;
          wasAutoDetected = true;
          console.log(`[Timer] ✅ Auto-detected event title: "${label}"`);

          // Hosts routinely put the show in the event name and the range in
          // its description ("Tales From the Crypt" / "Season 6 episodes
          // 4 - 7"), so the range only surfaces when both are read together.
          detectedRange = parseEventEpisodeRange(event.name, event.description);
          if (detectedRange) {
            console.log(`[Timer] ✅ Auto-detected episode range: S${detectedRange.season} E${detectedRange.episodeStart}-E${detectedRange.episodeEnd} (show: "${detectedRange.showName}")`);
          }
        } else {
          console.log(`[Timer] ❌ No matching event found for auto-detection`);
        }
      } else if (autoDetectMode === 'off') {
        console.log(`[Timer] ❌ Watch-party auto-detection is disabled for this server`);
      } else {
        console.log(`[Timer] ❌ Channel ${channelId} is not in configured watch party channels`);
      }
    } else {
      console.log(`[Timer] Manual label provided: "${label}"`);
    }

    // Explicit movie:/tv: option: the user told us the type up front, so
    // there's no ambiguity to resolve — skip straight to a single-type
    // search instead of the movie+TV+boardgame merge below. This also makes
    // the landslide auto-select more reliable, since it no longer needs the
    // "other types came back empty" gate the merged search relies on.
    if (explicitType && !duration) {
      const query = explicitType === 'movie' ? movieOption : tvOption;

      if (explicitType === 'tv') {
        const explicitRange = parseEpisodeRange(query);
        if (explicitRange) {
          console.log(`[Timer] Detected episode range in tv option "${query}": S${explicitRange.season} E${explicitRange.episodeStart}-E${explicitRange.episodeEnd} (show: "${explicitRange.showName}")`);
          try {
            const showResults = await hybridSearch(explicitRange.showName, searchTVShows, 'tv', getTVAlternativeTitles);
            const landslideShow = showResults.length > 1 ? pickLandslideWinner(showResults, explicitRange.showName) : null;

            if (!showResults || showResults.length === 0) {
              console.log(`[Timer] No show found for "${explicitRange.showName}", continuing without duration`);
              label = explicitRange.showName;
              noRuntimeFound = true;
            } else if (showResults.length === 1 || landslideShow) {
              const show = landslideShow || showResults[0];
              label = show.name;
              explicitMedia = {
                tmdbId: show.id,
                type: 'tv',
                episodeRange: {
                  season: explicitRange.season,
                  episodeStart: explicitRange.episodeStart,
                  episodeEnd: explicitRange.episodeEnd,
                },
              };
              const result = await resolveEpisodeRangeDuration(show.id, explicitRange, getEpisodeBufferMinutes(guildConfig));
              if (result) {
                duration = result.duration;
                episodeRangeBreakdown = result.breakdown;
              } else {
                noRuntimeFound = true;
              }
            } else {
              console.log(`[Timer] Found ${showResults.length} shows matching "${explicitRange.showName}", showing selection menu`);

              const options = [
                buildSkipOption(theme),
                ...showResults.slice(0, 24).map((result) => {
                  const title = result.name;
                  const year = result.first_air_date;
                  const yearStr = year ? ` (${year.split('-')[0]})` : '';
                  const overview = result.overview ? result.overview.substring(0, 97) + '...' : 'No description';

                  return {
                    label: `${title}${yearStr}`.substring(0, 100),
                    description: overview.substring(0, 100),
                    value: `timer_tv_${result.id}_${theme}_range_${explicitRange.season}_${explicitRange.episodeStart}_${explicitRange.episodeEnd}`,
                  };
                }),
              ];

              const selectMenu = new StringSelectMenuBuilder()
                .setCustomId('timer_select_runtime')
                .setPlaceholder('Start now, or pick the correct show')
                .addOptions(options);

              const row = new ActionRowBuilder().addComponents(selectMenu);

              // NOTE: parsed by selectHandler.js's
              // /Confirm Show for "(.+?)" \(S\d+/ regex — keep them in sync.
              const embed = new EmbedBuilder()
                .setColor(0x0099FF)
                .setTitle(`🎬 Confirm Show for "${explicitRange.showName}" (S${explicitRange.season} E${explicitRange.episodeStart}-E${explicitRange.episodeEnd})`)
                .setDescription(
                  `**Just want to start?** Pick the first option — the timer starts right away.\n\n` +
                  `Or select the correct show below to sum episodes ${explicitRange.episodeStart}-${explicitRange.episodeEnd} and set the duration automatically ` +
                  `(${showResults.length} possible matches).`
                )
                .setFooter({ text: 'Select from the menu below' });

              await interaction.editReply({ embeds: [embed], components: [row] });
              return;
            }
          } catch (error) {
            console.error('[Timer] Error detecting episode range runtime:', error);
          }

          // Range notation was found and handled above (resolved, picker
          // shown and returned, or failed gracefully with label/noRuntimeFound
          // set) — the `!label` guard below skips the plain search as a result.
        }
      }

      // Plain single-type search — runs for movie:, or for tv: when the
      // value didn't match episode-range notation (a plain show name).
      if (!label && !duration && !noRuntimeFound) {
        const searchFn = explicitType === 'movie' ? searchMovies : searchTVShows;
        const altTitlesFn = explicitType === 'movie' ? getMovieAlternativeTitles : getTVAlternativeTitles;

        try {
          const results = await hybridSearch(query, searchFn, explicitType, altTitlesFn);
          const landslideWinner = results.length > 1 ? pickLandslideWinner(results, query) : null;

          if (!results || results.length === 0) {
            console.log(`[Timer] No ${explicitType} found for "${query}", continuing without duration`);
            label = query;
            noRuntimeFound = true;
          } else if (results.length === 1 || landslideWinner) {
            const result = landslideWinner || results[0];
            label = result.title || result.name;
            console.log(`[Timer] Found single ${explicitType} match: ${label}`);
            explicitMedia = { tmdbId: result.id, type: explicitType, episodeRange: null };

            let runtime = null;
            if (explicitType === 'movie') {
              const details = await getMovieDetails(result.id);
              runtime = details?.runtime;
            } else {
              // Same rule as the auto-detected path: a bare show name says
              // nothing about how many episodes are being watched, so a
              // single episode's runtime is a guess that usually ends the
              // timer early. Someone who wants a precise TV duration can say
              // so — `tv:"Severance S2: E1-E3"` takes the range path above.
              console.log(`[Timer] TV match "${label}" has no episode range — leaving duration unset`);
              runtime = null;
              explicitMatchedWithoutDuration = true;
            }

            if (runtime && runtime > 0) {
              duration = runtime + 10;
              console.log(`[Timer] ✅ Auto-detected duration: ${runtime}min + 10min buffer = ${duration}min`);
            }
          } else {
            console.log(`[Timer] Found ${results.length} ${explicitType} results, showing selection menu`);

            const options = [
              buildSkipOption(theme),
              ...results.slice(0, 24).map((result) => {
                const title = result.title || result.name;
                const year = result.release_date || result.first_air_date;
                const yearStr = year ? ` (${year.split('-')[0]})` : '';
                const overview = result.overview ? result.overview.substring(0, 97) + '...' : 'No description';

                return {
                  label: `${title}${yearStr}`.substring(0, 100),
                  description: overview.substring(0, 100),
                  value: `timer_${explicitType}_${result.id}_${theme}`,
                };
              }),
            ];

            const selectMenu = new StringSelectMenuBuilder()
              .setCustomId('timer_select_runtime')
              .setPlaceholder(`Start now, or pick the correct ${explicitType === 'movie' ? 'movie' : 'show'}`)
              .addOptions(options);

            const row = new ActionRowBuilder().addComponents(selectMenu);

            // NOTE: parsed by selectHandler.js's /Confirm Title for "(.+)"/
            // regex — keep them in sync.
            const embed = new EmbedBuilder()
              .setColor(0x0099FF)
              .setTitle(`🎬 Confirm Title for "${query}"`)
              .setDescription(
                `**Just want to start?** Pick the first option — the timer starts right away.\n\n` +
                `Or select the correct title below to set the duration automatically ` +
                `(${results.length} possible matches).`
              )
              .setFooter({ text: 'Select from the menu below' });

            await interaction.editReply({ embeds: [embed], components: [row] });
            return;
          }
        } catch (error) {
          console.error(`[Timer] Error detecting ${explicitType} runtime:`, error);
          label = query;
        }
      }
    }

    if (!explicitType && !duration) {
      await runTitleSearchAndDecide(interaction, { channelId, userId, username, label, theme, guildConfig, wasAutoDetected, detectedRange, autoDetectMode });
    } else {
      if (duration) {
        duration = clampTimerDuration(duration, guildConfig);
      }

      if (episodeRangeBreakdown && episodeRangeBreakdown.episodeCount > 1) {
        await interaction.followUp({
          content: buildEpisodeRangeBreakdownMessage(episodeRangeBreakdown),
          ephemeral: true,
        });
      }

      if (noRuntimeFound && !duration) {
        const capNote = guildConfig?.maxTimerDurationUnlimited === true
          ? 'this timer will run until manually stopped (`/timer stop`), unless you set a duration.'
          : `this timer will auto-stop after ${guildConfig?.maxTimerDurationMinutes || 360} minutes (the server default) with a warning before it ends, unless you set a duration.`;
        await interaction.followUp({
          content: `⚠️ Couldn't find a runtime for "${label}" — ${capNote}`,
          ephemeral: true,
        });
      } else if (explicitMatchedWithoutDuration && !duration) {
        const capNote = guildConfig?.maxTimerDurationUnlimited === true
          ? 'It will run until someone stops it.'
          : `It will auto-stop after ${guildConfig?.maxTimerDurationMinutes || 360} minutes (the server default), with a warning before it ends.`;
        await interaction.followUp({
          content:
            `📺 Started **${label}** without a duration — episode counts vary, so guessing one would likely cut the party short. ` +
            `${capNote}\n\nFor an exact duration, include the episodes (e.g. \`/timer start tv:"${label} S1: E1-E3"\`) or set one with \`/timer adjust\`.`,
          ephemeral: true,
        });
      }

      // Check if timer already exists and start countdown
      await startTimerCountdown(interaction, channelId, userId, username, label, duration, theme, guildConfig, false, explicitMedia);
    }
  } else if (subcommand === 'stop') {
    const activeTimer = getTimerStatus(channelId);

    if (activeTimer) {
      const guildConfig = await loadGuildConfig(interaction.guildId);
      if (!canControlTimerPauseStop(activeTimer, interaction.user.id, interaction.member, guildConfig)) {
        return await interaction.reply({
          content: '❌ Only the person who started the timer or server administrators/moderators can stop it.',
          ephemeral: true,
        });
      }
    }

    const result = stopTimer(channelId);

    if (result) {
      // Automatically log to watch history if timer has a label
      if (result.label) {
        await autoLogTimerToWatchHistory(
          interaction,
          result.label,
          result.elapsedFormatted,
          result.username,
          interaction.user.username,
          channelId,
          result.userId,
          result
        );
      } else {
        // Timer without label - show button to manually log
        const embed = new EmbedBuilder()
          .setColor(0xFF0000)
          .setTitle('⏹️ Timer Stopped 🛑')
          .setDescription('Timer has been stopped')
          .addFields(
            {
              name: 'Total Time',
              value: result.elapsedFormatted,
              inline: true,
            },
            {
              name: 'Started by',
              value: result.username,
              inline: true,
            },
            {
              name: 'Stopped by',
              value: interaction.user.username,
              inline: true,
            }
          )
          .setFooter({ text: 'Use the button below to log what you watched • Use /timer pause during breaks instead of stopping' })
          .setTimestamp();

        // Add button for manual logging (timer starter/mods/admins only)
        const button = new ButtonBuilder()
          .setCustomId(`log_watched_${channelId}_${result.userId}`)
          .setLabel('Log to Watch History')
          .setStyle(ButtonStyle.Primary)
          .setEmoji('📝');

        const row = new ActionRowBuilder().addComponents(button);

        await interaction.reply({ embeds: [embed], components: [row] });
      }
    } else {
      await interaction.reply({
        content: '❌ No active timer in this channel. Use `/timer start` to begin one.',
        ephemeral: true,
      });
    }
  } else if (subcommand === 'pause') {
    const timer = getTimerStatus(channelId);

    if (!timer) {
      return await interaction.reply({
        content: '❌ No active timer in this channel. Use `/timer start` to begin one.',
        ephemeral: true,
      });
    }

    const guildConfig = await loadGuildConfig(interaction.guildId);
    if (!canControlTimerPauseStop(timer, interaction.user.id, interaction.member, guildConfig)) {
      return await interaction.reply({
        content: '❌ Only the person who started the timer or server administrators/moderators can pause it.',
        ephemeral: true,
      });
    }

    if (timer.paused) {
      return await interaction.reply({
        content: '❌ This timer is already paused. Use `/timer resume` to continue it.',
        ephemeral: true,
      });
    }

    const result = pauseTimer(channelId);

    const fields = [
      {
        name: 'Elapsed Time',
        value: result.elapsedFormatted,
        inline: true,
      },
    ];

    if (result.hadDuration) {
      fields.push({
        name: 'Time Remaining',
        value: result.remainingFormatted,
        inline: true,
      });
    }

    const embed = new EmbedBuilder()
      .setColor(0xFFA500)
      .setTitle('⏸️ Timer Paused')
      .setDescription(timer.label ? `**${timer.label}**` : 'Timer paused')
      .addFields(fields)
      .setFooter({ text: 'Use /timer resume to continue' })
      .setTimestamp();

    await interaction.reply({ embeds: [embed] });
  } else if (subcommand === 'resume') {
    const timer = getTimerStatus(channelId);

    if (!timer) {
      return await interaction.reply({
        content: '❌ No active timer in this channel. Use `/timer start` to begin one.',
        ephemeral: true,
      });
    }

    const guildConfig = await loadGuildConfig(interaction.guildId);
    if (!canControlTimerPauseStop(timer, interaction.user.id, interaction.member, guildConfig)) {
      return await interaction.reply({
        content: '❌ Only the person who started the timer or server administrators/moderators can resume it.',
        ephemeral: true,
      });
    }

    if (!timer.paused) {
      return await interaction.reply({
        content: '❌ This timer is not paused.',
        ephemeral: true,
      });
    }

    const result = resumeTimer(channelId, interaction.client);

    const fields = [
      {
        name: 'Elapsed Time',
        value: result.elapsedFormatted,
        inline: true,
      },
    ];

    if (result.hadDuration) {
      fields.push({
        name: 'Time Remaining',
        value: result.remainingFormatted,
        inline: true,
      });
    }

    const embed = new EmbedBuilder()
      .setColor(0x00FF00)
      .setTitle('▶️ Timer Resumed')
      .setDescription(timer.label ? `**${timer.label}**` : 'Timer resumed')
      .addFields(fields)
      .setFooter({ text: result.hadDuration ? 'Auto-stop is back on track' : 'Use /timer stop to end the timer' })
      .setTimestamp();

    await interaction.reply({ embeds: [embed] });
  } else if (subcommand === 'status' || subcommand === 'check') {
    // Public by default: a watch party is a shared activity, and someone
    // asking how far in they are is almost always asking on everyone's
    // behalf. `?? true` rather than `|| true` so an explicit public:false
    // still keeps it private — getBoolean returns null when unset, and `||`
    // would swallow a deliberate false along with it.
    const isPublic = interaction.options.getBoolean('public') ?? true;
    const timer = getTimerStatus(channelId);

    if (timer) {
      // Deliberately minimal: most people run this to glance at how far in
      // they are, so it answers that in one line rather than spreading four
      // fields, a description, a footer and a timestamp down the channel.
      //
      // Durations read as "2h 43m" rather than H:MM:SS — "2:43:32" looks like
      // a clock time, and "5:32" is ambiguous between hours and minutes.
      const hasDisplayableDuration = timer.duration && !timer.isFallbackDuration;

      const state = timer.paused
        ? '⏸️ Paused'
        : (timer.isExpired ? '⏰ Expired' : '⏱️ Timer');

      // Elapsed carries seconds — people sync a watch party against this
      // number, so "2h 43m" alone isn't precise enough to start on.
      const elapsed = formatDurationHuman(timer.elapsedMs, { showSeconds: true });

      // Duration appears ONLY when it came from a real title lookup or the
      // user typed it. The server's fallback cap is a backstop against a
      // timer running forever — it says nothing about how long the film is
      // or when it ends, so showing it here answers the question wrongly and
      // just adds clutter. A timer without a known runtime simply shows how
      // far in it is. (/timer status's job is progress; the auto-stop
      // deadline still announces itself via the expiry warning.)
      const stats = [`**Elapsed:** ${elapsed}`];
      if (hasDisplayableDuration) {
        stats.push(`**Duration:** ${formatMinutesHuman(timer.duration)}`);
      }

      // A video player's scrubber between the heading and the numbers, but
      // only for a real duration (timerScrubber returns null otherwise, for
      // the same reason Duration is left out above). A snapshot: nothing
      // edits this reply as the film runs.
      const scrubber = timerScrubber(timer);

      const embed = new EmbedBuilder()
        .setColor(timer.paused ? 0xFFA500 : (timer.isExpired ? 0xFF0000 : 0x5865F2))
        .setDescription([
          `### ${state}${timer.label ? `: ${timer.label}` : ''}`,
          scrubber,
          stats.join('\u2003'),
        ].filter(Boolean).join('\n'));

      await interaction.reply({ embeds: [embed], ephemeral: !isPublic });
    } else {
      await interaction.reply({
        content: '❌ No active timer in this channel. Use `/timer start` to begin one.',
        ephemeral: true,
      });
    }
  } else if (subcommand === 'remind') {
    await runRemind(interaction);
  } else if (subcommand === 'title') {
    const requested = interaction.options.getString('title');
    const timer = getTimerStatus(channelId);

    if (!timer) {
      return await interaction.reply({
        content: '❌ No active timer in this channel. Use `/timer start` to begin one.',
        ephemeral: true,
      });
    }

    if (!canSetTimerTitle(timer, interaction.user.id, interaction.member)) {
      return await interaction.reply({
        content: `❌ **${timer.label}** is already set as the title. Only the person who started the timer or a moderator can change it.`,
        ephemeral: true,
      });
    }

    await interaction.deferReply({ ephemeral: true });

    // Works like /movie and /tv: a confident match is taken outright, an
    // ambiguous one gets a picker, and only a title TMDB has never heard of
    // is saved as typed. It used to save the raw text whenever the match
    // wasn't certain, so "the thing" or "fargo" named the timer but left it
    // unidentified — and /timer stop then re-guessed it for watch history.
    // Episode-range notation still works; it's how a multi-episode party is
    // named.
    const episodeRange = parseEpisodeRange(requested);

    let resolved = null;
    let candidates = [];
    try {
      if (episodeRange) {
        const shows = await hybridSearch(episodeRange.showName, searchTVShows, 'tv', getTVAlternativeTitles);
        const show = shows.length === 1 ? shows[0] : pickLandslideWinner(shows, episodeRange.showName);
        if (show) {
          resolved = { label: requested, media: titleMedia('tv', show.id, episodeRange) };
        } else {
          candidates = shows.slice(0, 24).map(r => ({ ...r, type: 'tv' }));
        }
      } else {
        // The same matcher the event-request streaming line uses
        const { match, movies, shows, query, year } = await searchWatchTitle(requested);
        // ...plus /movie's landslide rule, for a fuzzy query whose top
        // result is decisive and the other type came back empty.
        const movieWinner = !match && shows.length === 0 && movies.length > 1 ? pickLandslideWinner(movies, query, year) : null;
        const tvWinner = !match && movies.length === 0 && shows.length > 1 ? pickLandslideWinner(shows, query, year) : null;
        const landslide = movieWinner ? { r: movieWinner, type: 'movie' } : tvWinner ? { r: tvWinner, type: 'tv' } : null;
        if (match) {
          resolved = { label: match.label, media: titleMedia(match.type, match.tmdbId) };
        } else if (landslide) {
          resolved = { label: landslide.r.title || landslide.r.name, media: titleMedia(landslide.type, landslide.r.id) };
        } else {
          candidates = buildTitleCandidates(movies, shows, query);
        }
      }
    } catch (error) {
      console.error('[Timer] Title lookup failed:', error.message);
    }

    if (!resolved && candidates.length > 0) {
      await interaction.editReply(buildTitlePicker(requested, candidates, {
        channelId,
        timerStartTime: timer.startTime,
        episodeRange,
      }));
      return;
    }

    // Nothing matched at all — still record what they typed. An approximate
    // label beats an unnamed timer, and /timer stop re-searches it anyway
    // when there's no stored id.
    await applyTimerTitle(interaction, resolved?.label || requested, resolved?.media || null);

  } else if (subcommand === 'adjust') {
    const requestedDuration = interaction.options.getInteger('duration');
    const timer = getTimerStatus(channelId);

    if (!timer) {
      return await interaction.reply({
        content: '❌ No active timer in this channel. Use `/timer start` to begin one.',
        ephemeral: true,
      });
    }

    if (timer.userId !== interaction.user.id && !isAdmin(interaction.member)) {
      return await interaction.reply({
        content: '❌ Only the person who started the timer or server administrators/moderators can adjust it.',
        ephemeral: true,
      });
    }

    if (timer.paused) {
      return await interaction.reply({
        content: '❌ This timer is paused. Use `/timer resume` first, then adjust the duration.',
        ephemeral: true,
      });
    }

    const guildConfig = await loadGuildConfig(interaction.guildId);
    const newDuration = clampTimerDuration(requestedDuration, guildConfig);
    const wasClamped = newDuration !== requestedDuration;

    const result = adjustTimerDuration(channelId, newDuration, interaction.client);

    if (!result || result.error) {
      const errorMsg = result?.message || 'Failed to adjust timer duration.';
      return await interaction.reply({
        content: `❌ ${errorMsg}`,
        ephemeral: true,
      });
    }

    const embed = new EmbedBuilder()
      .setColor(0x00FF00)
      .setTitle('⚙️ Timer Duration Adjusted')
      .setDescription(timer.label ? `**${timer.label}**` : 'Timer duration updated')
      .addFields(
        {
          name: 'New Total Duration',
          value: `${newDuration} minutes (${formatRuntime(newDuration)})`,
          inline: true,
        },
        {
          name: 'Time Elapsed',
          value: result.elapsedFormatted,
          inline: true,
        },
        {
          name: 'Time Remaining',
          value: result.remainingFormatted,
          inline: true,
        }
      )
      .setFooter({
        text: wasClamped
          ? `Capped at this server's ${newDuration}-minute max (use /eggshen-config settings max-timer-duration to change)`
          : 'Timer will auto-stop when the new duration is reached',
      })
      .setTimestamp();

    await interaction.reply({ embeds: [embed] });

  } else if (subcommand === 'autostop') {
    const action = interaction.options.getString('autostop');
    const duration = interaction.options.getInteger('duration');
    const timer = getTimerStatus(channelId);
    
    if (!timer) {
      return await interaction.reply({
        content: '❌ No active timer in this channel. Use `/timer start` to begin one.',
        ephemeral: true,
      });
    }

    if (timer.userId !== interaction.user.id && !isAdmin(interaction.member)) {
      return await interaction.reply({
        content: '❌ Only the person who started the timer or server administrators/moderators can change its auto-stop settings.',
        ephemeral: true,
      });
    }

    if (action === 'disable') {
      // Disable auto-stop
      if (!timer.duration && !timer.endTime) {
        return await interaction.reply({
          content: '❌ This timer does not have auto-stop enabled. It already requires manual stopping.',
          ephemeral: true,
        });
      }
      
      const success = disableTimerAutostop(channelId);
      
      if (!success) {
        return await interaction.reply({
          content: '❌ Failed to disable auto-stop for this timer.',
          ephemeral: true,
        });
      }
      
      const embed = new EmbedBuilder()
        .setColor(0xFFA500)
        .setTitle('🚫 Auto-Stop Disabled')
        .setDescription(timer.label ? `**${timer.label}**\n\nAuto-stop has been disabled.` : 'Auto-stop has been disabled.')
        .addFields(
          {
            name: 'Timer Status',
            value: 'Timer will continue running until manually stopped',
            inline: false,
          },
          {
            name: 'Time Elapsed',
            value: timer.elapsedFormatted,
            inline: true,
          },
          {
            name: 'Started by',
            value: timer.username,
            inline: true,
          }
        )
        .setFooter({ text: 'Use /timer stop to end the timer when finished' })
        .setTimestamp();
      
      await interaction.reply({ embeds: [embed] });
      
    } else if (action === 'enable') {
      // Enable auto-stop
      if (!duration) {
        return await interaction.reply({
          content: '❌ You must specify a `duration` parameter when enabling auto-stop (e.g., `duration:140` for 2h 20m).',
          ephemeral: true,
        });
      }

      if (timer.duration && timer.endTime) {
        return await interaction.reply({
          content: '❌ This timer already has auto-stop enabled. Use `/timer adjust duration:[minutes]` to change the duration.',
          ephemeral: true,
        });
      }

      const guildConfig = await loadGuildConfig(interaction.guildId);
      const clampedDuration = clampTimerDuration(duration, guildConfig);
      const wasClamped = clampedDuration !== duration;

      const result = adjustTimerDuration(channelId, clampedDuration, interaction.client);

      if (!result || result.error) {
        const errorMsg = result?.message || 'Failed to enable auto-stop for this timer.';
        return await interaction.reply({
          content: `❌ ${errorMsg}`,
          ephemeral: true,
        });
      }

      const embed = new EmbedBuilder()
        .setColor(0x00FF00)
        .setTitle('✅ Auto-Stop Enabled')
        .setDescription(timer.label ? `**${timer.label}**\n\nAuto-stop has been enabled.` : 'Auto-stop has been enabled.')
        .addFields(
          {
            name: 'Total Duration',
            value: `${clampedDuration} minutes (${formatRuntime(clampedDuration)})`,
            inline: true,
          },
          {
            name: 'Time Elapsed',
            value: result.elapsedFormatted,
            inline: true,
          },
          {
            name: 'Time Remaining',
            value: result.remainingFormatted,
            inline: true,
          }
        )
        .setFooter({
          text: wasClamped
            ? `Capped at this server's ${clampedDuration}-minute max (use /eggshen-config settings max-timer-duration to change)`
            : 'Timer will automatically stop when duration is reached',
        })
        .setTimestamp();

      await interaction.reply({ embeds: [embed] });
    }
  }
}

/**
 * Start timer countdown and begin timer (always posts publicly to channel)
 * Exported function that can be called from selectHandler
 * @param {object} interaction - Discord interaction
 * @param {string} channelId - Channel ID
 * @param {string} userId - User ID
 * @param {string} username - Username
 * @param {string} label - Timer label
 * @param {number} duration - Duration in minutes (optional)
 * @param {string} theme - Timer theme (modern/classic)
 * @param {object} guildConfig - Guild config, used to resolve the fallback duration cap when none was detected
 * @param {boolean} fromSelection - Deprecated parameter (always posts publicly now)
 */
/**
 * @param {object|null} [media] - What the timer is for, when the start flow
 *   managed to identify it: `{tmdbId, type, episodeRange}`. Persisted on the
 *   timer record so /timer stop can log the right title instead of
 *   re-searching TMDB from the label and taking whatever comes back first.
 *   Null whenever the title was skipped or never resolved.
 */
// A full-width rule. Discord sizes an embed to its widest line, so this is
// what stops a short title rendering as a cramped little box.
const CARD_RULE = '━━━━━━━━━━━━━━━━━━━━━━━━━━━━';

/**
 * Art for the title a timer is for, if we know what it is: the portrait poster
 * and the landscape backdrop, from a single TMDB lookup.
 *
 * Purely decorative — a timer must never wait on, or fail because of, an art
 * lookup, so every failure resolves to nulls and the countdown runs exactly as
 * before.
 *
 * Discord gives no control over how large it renders an embed image: setImage
 * always fills the card width whatever rendition you send, so the requested
 * rendition affects sharpness, never size. The real levers are setImage vs
 * setThumbnail, and the image's ASPECT RATIO — at a fixed width a 16:9
 * backdrop is roughly half the height of a 2:3 poster. That is why this returns
 * both shapes instead of taking a pixel size.
 *
 * `backdropUrl` falls back to the poster, since plenty of older or obscure
 * titles have no backdrop and losing the art entirely would be worse than a
 * taller card.
 *
 * @param {object|null} media - {tmdbId, type} captured when the title was resolved
 * @param {object|null} [knownDetails] - TMDB details already in hand, to skip the lookup
 * @returns {Promise<{posterUrl: string|null, backdropUrl: string|null}>}
 */
async function fetchTimerArt(media, knownDetails = null) {
  const none = { posterUrl: null, backdropUrl: null };

  if (!media?.tmdbId || (media.type !== 'movie' && media.type !== 'tv')) {
    return none;
  }

  try {
    // /timer title already fetched the details for the runtime — reuse them
    const details = knownDetails || (media.type === 'movie'
      ? await getMovieDetails(media.tmdbId)
      : await getTVShowDetails(media.tmdbId));

    const posterUrl = details?.poster_path
      ? getPosterUrl(details.poster_path, 'w342')
      : null;
    const backdropUrl = details?.backdrop_path
      ? getBackdropUrl(details.backdrop_path, 'w780')
      : posterUrl;

    return { posterUrl, backdropUrl };
  } catch (error) {
    console.error('[Timer] Art lookup failed (continuing without art):', error.message);
    return none;
  }
}

export async function startTimerCountdown(interaction, channelId, userId, username, label, duration, theme, guildConfig, fromSelection = false, media = null) {
  // Check if timer already exists
  const existingTimer = getTimerStatus(channelId);
  if (existingTimer) {
    const embed = new EmbedBuilder()
      .setColor(0xFF9900)
      .setTitle('⚠️ Timer Already Running')
      .setDescription('There is already an active timer in this channel.')
      .addFields(
        {
          name: 'Current Timer',
          value: existingTimer.label || 'No label',
          inline: true,
        },
        {
          name: 'Elapsed Time',
          value: existingTimer.elapsedFormatted,
          inline: true,
        },
        {
          name: 'Started by',
          value: existingTimer.username,
          inline: true,
        }
      )
      .setFooter({ text: 'Use /timer stop to end the current timer first' });

    await interaction.editReply({ embeds: [embed] });
    return;
  }

  // No real duration was detected or provided (no label, search found
  // nothing, or the user chose "Skip" from the selection menu) — rather than
  // running forever unnoticed, fall back to the server's configured safety
  // cap so the timer actually has an end, and flag it as a fallback so
  // timerScheduler.js knows to warn before it silently expires. A duration
  // that WAS detected/provided (even if later clamped down to the cap) is a
  // real, informed value and never gets flagged this way.
  //
  // If the server has disabled the cap entirely (unlimited:true), there's no
  // fallback value to apply — the timer just runs with no duration, same as
  // /timer autostop disable, and isFallbackDuration stays false since there's
  // no endTime for the scheduler to warn against anyway.
  const isFallbackDuration = !duration && guildConfig?.maxTimerDurationUnlimited !== true;
  if (isFallbackDuration) {
    duration = guildConfig?.maxTimerDurationMinutes || 360;
  }

  // If coming from selection menu, dismiss the ephemeral message and post publicly
  // Always post countdown publicly to channel (not ephemeral)
  // Dismiss the ephemeral interaction reply first
  try {
    await interaction.editReply({ content: '⏱️ Starting timer...', embeds: [], components: [] });
  } catch (error) {
    // If edit fails, ignore - might already be deleted
  }
  
  // Post countdown publicly to channel
  const channel = interaction.channel;
  const titleLine = label ? `**${label}**` : '**The Overlord of Time**';
  
  if (theme === 'classic') {
      // Classic theme - post to channel
      let message = await channel.send(`${titleLine} **COUNTDOWN STARTING**`);
      await new Promise(resolve => setTimeout(resolve, 1000));
      
      await message.edit(`${titleLine} **COUNTDOWN STARTING**\n${titleLine} **HIT PLAY AT** 🚨**:regional_indicator_g::regional_indicator_o:**🚨`);
      await new Promise(resolve => setTimeout(resolve, 1000));
      
      const countdownMessages = [
        `${titleLine} **COUNTDOWN STARTING**\n${titleLine} **HIT PLAY AT** 🚨**:regional_indicator_g::regional_indicator_o:**🚨\n${titleLine} :five:`,
        `${titleLine} **COUNTDOWN STARTING**\n${titleLine} **HIT PLAY AT** 🚨**:regional_indicator_g::regional_indicator_o:**🚨\n${titleLine} :five:\n${titleLine} :four:`,
        `${titleLine} **COUNTDOWN STARTING**\n${titleLine} **HIT PLAY AT** 🚨**:regional_indicator_g::regional_indicator_o:**🚨\n${titleLine} :five:\n${titleLine} :four:\n${titleLine} :three:`,
        `${titleLine} **COUNTDOWN STARTING**\n${titleLine} **HIT PLAY AT** 🚨**:regional_indicator_g::regional_indicator_o:**🚨\n${titleLine} :five:\n${titleLine} :four:\n${titleLine} :three:\n${titleLine} :two:`,
        `${titleLine} **COUNTDOWN STARTING**\n${titleLine} **HIT PLAY AT** 🚨**:regional_indicator_g::regional_indicator_o:**🚨\n${titleLine} :five:\n${titleLine} :four:\n${titleLine} :three:\n${titleLine} :two:\n${titleLine} :one:`,
        `${titleLine} **COUNTDOWN STARTING**\n${titleLine} **HIT PLAY AT** 🚨**:regional_indicator_g::regional_indicator_o:**🚨\n${titleLine} :five:\n${titleLine} :four:\n${titleLine} :three:\n${titleLine} :two:\n${titleLine} :one:\n${titleLine} 🚨**:regional_indicator_g::regional_indicator_o:**🚨`,
        `${titleLine} **COUNTDOWN STARTING**\n${titleLine} **HIT PLAY AT** 🚨**:regional_indicator_g::regional_indicator_o:**🚨\n${titleLine} :five:\n${titleLine} :four:\n${titleLine} :three:\n${titleLine} :two:\n${titleLine} :one:\n${titleLine} 🚨**:regional_indicator_g::regional_indicator_o:**🚨\n${titleLine} **Timer started**`
      ];
      
      for (const msg of countdownMessages) {
        await new Promise(resolve => setTimeout(resolve, 1000));
        await message.edit(msg);
      }
      
      startTimer(channelId, userId, username, label, duration, interaction.client, isFallbackDuration, media);
      // The party has started: the channel's ready check stops taking answers
      closeForTimer(interaction.client, channelId);
      return;
      
    } else {
      // Modern theme - post to channel
      // The countdown is one starting light: red while you wait (5-4-3),
      // yellow to get set (2), green to go (1). The embed's accent stripe,
      // its emoji, and the block row all carry the SAME colour at each step —
      // when they diverged, the card said one thing and the posted number
      // said another, and neither read as a countdown.
      const RED = 0xFF0000;
      const YELLOW = 0xFFCC00;
      const GREEN = 0x00FF00;

      const countdownSteps = [
        { num: 5, color: RED, emoji: '🔴', blocks: '🟥🟥🟥🟥🟥' },
        { num: 4, color: RED, emoji: '🔴', blocks: '🟥🟥🟥🟥⬜' },
        { num: 3, color: RED, emoji: '🔴', blocks: '🟥🟥🟥⬜⬜' },
        { num: 2, color: YELLOW, emoji: '🟡', blocks: '🟨🟨⬜⬜⬜' },
        { num: 1, color: GREEN, emoji: '🟢', blocks: '🟩⬜⬜⬜⬜' },
      ];

      // Fetched before the countdown starts so the art is already in hand and
      // no step has to wait on TMDB mid-count.
      // One lookup, both shapes: the small countdown thumbnails want the
      // portrait poster, the full-width Now Playing image wants the landscape
      // backdrop. See fetchTimerArt on why shape, not pixel size, is the lever
      // for how much channel the card takes up.
      const { posterUrl, backdropUrl } = await fetchTimerArt(media);

      const titleLine = label ? `## ${label}` : '## Watch Party';

      const buildCountdownEmbed = (step) => {
        const embed = new EmbedBuilder()
          .setColor(step.color)
          .setTitle(`${step.emoji} STARTING TIMER ${step.emoji}`)
          .setDescription(`${titleLine}\n${CARD_RULE}\n# ${step.num}\n${step.blocks}`)
          .setFooter({ text: '🎬 Get ready!' });
        if (posterUrl) embed.setThumbnail(posterUrl);
        return embed;
      };

      let message = await channel.send({ embeds: [buildCountdownEmbed(countdownSteps[0])] });

      // From 3 onward the countdown is also spoken aloud in the channel,
      // because Discord never notifies on an edit — a countdown that only
      // animates the card in place is invisible to anyone not already
      // looking, which is how people were missing that a party had started.
      //
      // The ticks accumulate into ONE message rather than posting separately,
      // the way the classic theme does. A message per number repeats the
      // bot's author header above every single one, so three numbers cost six
      // lines of channel; appending to one message keeps the header once and
      // stacks the numbers under it.
      const AUDIBLE_FROM = 3;
      let tickerMessage = null;
      const tickLines = [];

      for (let i = 1; i < countdownSteps.length; i++) {
        await new Promise(resolve => setTimeout(resolve, 1000));
        const step = countdownSteps[i];
        await message.edit({ embeds: [buildCountdownEmbed(step)] });

        if (step.num <= AUDIBLE_FROM) {
          tickLines.push(`${step.emoji} **${step.num}**`);
          const content = tickLines.join('\n');

          try {
            // The first tick posts (and notifies); the rest grow it in place.
            tickerMessage = tickerMessage
              ? await tickerMessage.edit({ content })
              : await channel.send({ content });
          } catch (error) {
            // A failed tick must never stop the countdown.
          }
        }
      }

      await new Promise(resolve => setTimeout(resolve, 1000));

      if (tickerMessage) {
        tickLines.push('🎬 **GO!**');
        await tickerMessage.edit({ content: tickLines.join('\n') }).catch(() => {});
      }

      const goEmbed = new EmbedBuilder()
        .setColor(0x00FF00)
        .setTitle('🎬 🎥 🍿 GO! 🍿 🎥 🎬')
        .setDescription(`${titleLine}\n${CARD_RULE}\n# 🟢 START!\n🟩🟩🟩🟩🟩\n\n**Timer is now running!**`)
        .setFooter({ text: '⏱️ Timer started!' });
      if (posterUrl) goEmbed.setThumbnail(posterUrl);
      await message.edit({ embeds: [goEmbed] });
      
      startTimer(channelId, userId, username, label, duration, interaction.client, isFallbackDuration, media);
      // The party has started: the channel's ready check stops taking answers
      closeForTimer(interaction.client, channelId);
      
      await new Promise(resolve => setTimeout(resolve, 1000));
      
      const timerFields = [{
        name: 'Started by',
        value: `<@${userId}>`,
        inline: true,
      }];

      // A fallback duration (nothing typed, nothing detected) is an internal
      // auto-stop safety net only — not shown as if it were a real, known
      // duration. It still auto-stops and warns; it's just not displayed.
      if (duration && !isFallbackDuration) {
        timerFields.push({
          name: 'Duration',
          value: `${duration} minutes (auto-stop enabled)`,
          inline: true,
        });
      }

      // The scrubber at 0:00 shows how long the film runs. This card is
      // never edited (Doug's call: the live position is /timer status's
      // job), so it doesn't pretend to track anything. Real durations only.
      const startBar = duration && !isFallbackDuration ? startScrubber(duration) : null;

      const embed = new EmbedBuilder()
        .setColor(0x00FF00)
        .setTitle('▶️  NOW PLAYING')
        .setDescription(
          `${label ? `## ${label}` : '## Watch Party'}\n**The timer is running.**${startBar ? `\n${startBar}` : ''}`
        )
        .addFields(timerFields)
        .setFooter({ text: (duration && !isFallbackDuration) ? 'Timer will auto-stop when complete' : 'Use /timer stop to end the timer' })
        .setTimestamp();

      // Landscape, so the card stays about half as tall as the poster made it
      // while the art is still the feature. Falls back to the poster for a
      // title with no backdrop.
      if (backdropUrl) embed.setImage(backdropUrl);

      // Posted as a NEW message rather than editing the countdown, so it
      // actually notifies — and mentions the starter in the content, since a
      // mention inside an embed field never pings anyone. The countdown
      // message stays on GO above it as the visual lead-in.
      await channel.send({
        content: `<@${userId}> ▶️ **${label || 'Watch party'}** has started!`,
        embeds: [embed],
      });
      return;
    }
}

/**
 * Automatically log timer to watch history
 * @param {object} interaction - Discord interaction
 * @param {string} title - Timer title/label
 * @param {string} elapsedTime - Formatted elapsed time
 * @param {string} startedBy - Username who started timer
 * @param {string} stoppedBy - Username who stopped timer
 * @param {string} channelId - Channel ID
 */
async function autoLogTimerToWatchHistory(interaction, title, elapsedTime, startedBy, stoppedBy, channelId, starterUserId, timer = null) {
  // Defer reply
  await interaction.deferReply();

  // The entry, once saveWatchHistory has written it. A step after the save
  // that throws (the stats, the card) lands in the catch below, which used
  // to post the error card with the Log to Watch History button: the
  // auto-saved entry has no cardMessageId, so that button's form would save
  // the same watch party a second time. Logged means no button.
  let savedAs = null;

  try {
    const tmdb = await import('../services/tmdbService.js');
    const { saveWatchHistory } = await import('../utils/watchHistoryManager.js');
    const { trackSearch } = await import('../utils/statsTracker.js');
    const { resolveWatchedTitle, buildWatchLogNotes, buildPauseHint, isBoardGameTimer, BOARD_GAME_NOT_LOGGED, NOT_ON_TMDB } = await import('../utils/timerWatchLog.js');

    const pauseHint = buildPauseHint(timer);

    // Board games are never logged, so no Log button: its form searches
    // TMDB for the label and would log a movie or show of the same name
    if (isBoardGameTimer(timer)) {
      const embed = new EmbedBuilder()
        .setColor(0xFF0000)
        .setTitle('⏹️ Timer Stopped 🛑')
        .setDescription(`**${title}**\n\n${BOARD_GAME_NOT_LOGGED}`)
        .addFields(
          { name: 'Total Time', value: elapsedTime, inline: true },
          { name: 'Started by', value: startedBy, inline: true },
          { name: 'Stopped by', value: stoppedBy, inline: true },
        )
        .setFooter({ text: pauseHint })
        .setTimestamp();
      await interaction.editReply({ embeds: [embed] });
      return;
    }

    // Prefer the title the start flow already pinned down over re-searching
    // the label and hoping the first hit is right.
    const resolved = await resolveWatchedTitle(timer, title, tmdb);

    if (!resolved) {
      // Could not find title - show timer stopped message with manual log button
      const embed = new EmbedBuilder()
        .setColor(0xFF0000)
        .setTitle('⏹️ Timer Stopped 🛑')
        .setDescription(`**${title}**\n\n${NOT_ON_TMDB}`)
        .addFields(
          {
            name: 'Total Time',
            value: elapsedTime,
            inline: true,
          },
          {
            name: 'Started by',
            value: startedBy,
            inline: true,
          },
          {
            name: 'Stopped by',
            value: stoppedBy,
            inline: true,
          }
        )
        .setFooter({ text: `Use the button below to manually log to watch history • ${pauseHint}` })
        .setTimestamp();

      // Add button for manual logging (timer starter/mods/admins only)
      const button = new ButtonBuilder()
        .setCustomId(`log_watched_${channelId}_${starterUserId}`)
        .setLabel('Log to Watch History')
        .setStyle(ButtonStyle.Primary)
        .setEmoji('📝');

      const row = new ActionRowBuilder().addComponents(button);

      await interaction.editReply({ embeds: [embed], components: [row] });
      return;
    }

    const { tmdbId, type, details } = resolved;
    const fullTitle = details.title || details.name;
    const year = details.release_date || details.first_air_date;
    const yearStr = year ? year.split('-')[0] : '';
    const posterPath = details.poster_path ? `https://image.tmdb.org/t/p/w500${details.poster_path}` : null;

    // One show-level entry per watch party, with the episode range in the
    // notes — see buildWatchLogNotes for why it isn't one row per episode.
    await saveWatchHistory(interaction.guildId, {
      tmdbId,
      type,
      title: fullTitle,
      year: yearStr,
      notes: buildWatchLogNotes(elapsedTime, timer?.episodeRange),
      savedBy: stoppedBy,
      savedById: interaction.user.id,
      watchedAt: Date.now(),
      channelId: channelId,
      channelName: interaction.channel?.name || 'Unknown Channel',
    });
    savedAs = `${fullTitle}${yearStr ? ` (${yearStr})` : ''}`;
    
    // Track in stats
    await trackSearch(
      interaction.guildId,
      interaction.user.id,
      stoppedBy,
      'watched',
      fullTitle,
      yearStr
    );
    
    // Build confirmation embed
    const embed = new EmbedBuilder()
      .setColor(0x00FF00)
      .setTitle('⏹️ Timer Stopped & Logged 🛑📝')
      .setDescription(`**${fullTitle}** (${yearStr})\n\n✅ Automatically logged to watch history`)
      .addFields(
        {
          name: 'Total Time',
          value: elapsedTime,
          inline: true,
        },
        {
          name: 'Type',
          value: type === 'movie' ? 'Movie' : 'TV Show',
          inline: true,
        },
        {
          name: 'Channel',
          value: `<#${channelId}>`,
          inline: true,
        },
        {
          name: 'Started by',
          value: startedBy,
          inline: true,
        },
        {
          name: 'Stopped by',
          value: stoppedBy,
          inline: true,
        }
      )
      .setFooter({ text: `Use /watched history to view watch history • ${pauseHint}` })
      .setTimestamp();
    
    if (posterPath) {
      embed.setThumbnail(posterPath);
    }
    
    // No "Log to Watch History" button: this is logged. It used to carry one
    // as a "manual override", but the form it opened could only save the same
    // title a second time (see handlers/watchHistoryLog.js).
    await interaction.editReply({ embeds: [embed] });
    
  } catch (error) {
    console.error('[Timer] Error auto-logging to watch history:', error);

    // Saved before the error: it's logged, so say so, with no Log button
    // (see savedAs above). Worded as the logged card is, which the button
    // handler also reads as logged.
    if (savedAs) {
      const logged = new EmbedBuilder()
        .setColor(0x00FF00)
        .setTitle('⏹️ Timer Stopped & Logged 🛑📝')
        .setDescription(`**${savedAs}**\n\n✅ Automatically logged to watch history`)
        .addFields(
          { name: 'Total Time', value: elapsedTime, inline: true },
          { name: 'Started by', value: startedBy, inline: true },
          { name: 'Stopped by', value: stoppedBy, inline: true },
        )
        .setFooter({ text: 'Use /watched history to view watch history' })
        .setTimestamp();
      await interaction.editReply({ embeds: [logged], components: [] });
      return;
    }
    
    // Show timer stopped message with error
    const embed = new EmbedBuilder()
      .setColor(0xFF0000)
      .setTitle('⏹️ Timer Stopped 🛑')
      .setDescription(`**${title}**\n\n❌ Error logging to watch history: ${error.message}`)
      .addFields(
        {
          name: 'Total Time',
          value: elapsedTime,
          inline: true,
        },
        {
          name: 'Started by',
          value: startedBy,
          inline: true,
        },
        {
          name: 'Stopped by',
          value: stoppedBy,
          inline: true,
        }
      )
      .setFooter({ text: 'Use the button below to manually log to watch history • Only timer starter/mods/admins can log • Use /timer pause during breaks' })
      .setTimestamp();
    
    // Nothing was saved (savedAs is null), so the button can't double it.
    // Add button for manual logging (timer starter/mods/admins only)
    const button = new ButtonBuilder()
      .setCustomId(`log_watched_${channelId}_${starterUserId}`)
      .setLabel('Log to Watch History')
      .setStyle(ButtonStyle.Primary)
      .setEmoji('📝');

    const row = new ActionRowBuilder().addComponents(button);
    
    await interaction.editReply({ embeds: [embed], components: [row] });
  }
}


/**
 * Announce that a watch party is about to begin.
 *
 * Exported because `/watchparty remind` is the same feature under a second
 * name — it used to carry a byte-for-byte copy of this logic, which is how
 * it missed the year-suffix fix and kept returning nothing for an event
 * named "The Covenant (2006)". One implementation, two entry points.
 *
 * @param {import('discord.js').ChatInputCommandInteraction} interaction
 * @param {string} [logPrefix] - distinguishes the two callers in the logs
 */
export async function runRemind(interaction, logPrefix = 'Timer Remind') {
  await interaction.deferReply();
  
  try {
    const customMessage = interaction.options.getString('message');
    const roleToMention = interaction.options.getRole('role');
    
    // Try to detect event from Discord scheduled events
    const event = await findEventForChannel(interaction.guild, interaction.channel.id, { logPrefix });
    
    if (!event) {
      // editReply() can't make an already-public deferred reply ephemeral, so
      // delete the public placeholder and send the error as a followUp instead.
      await interaction.deleteReply();
      return await interaction.followUp({
        content: '❌ No scheduled event found for this channel!\n\nMake sure you have a Discord scheduled event set up for this channel (or with this channel mentioned in the location).',
        ephemeral: true
      });
    }
    
    const eventTitle = event.name;
    console.log(`[Timer Remind] Auto-detected event: "${eventTitle}"`);
    
    // Search TMDB for this title
    // Hosts name events "The Covenant (2006)"; TMDB matches that literally
    // and returns nothing, so the announcement silently loses its poster
    // and runtime. Same fix /timer start got — search without the year.
    const results = await searchEventTitle(eventTitle, logPrefix);
    
    if (results.length === 0) {
      // No TMDB results - just show a basic announcement
      const embed = new EmbedBuilder()
        .setColor('#FF6B9D')
        .setTitle('⏱️ Starting Timer Now!')
        .setDescription(`**${eventTitle}**\n\nTimer starting - get ready!`)
        .setFooter({ text: `Hosted by ${interaction.user.username}` })
        .setTimestamp();
      
      if (customMessage) {
        embed.addFields({ name: '💬 Host', value: customMessage });
      }
      
      // Add voice channel button if event has a voice channel
      const components = [];
      if (event.channelId) {
        const voiceChannel = interaction.guild.channels.cache.get(event.channelId);
        if (voiceChannel && (voiceChannel.type === 2 || voiceChannel.type === 13)) { // Voice or Stage
          const button = new ButtonBuilder()
            .setLabel('Join Voice Channel')
            .setStyle(ButtonStyle.Link)
            .setURL(`https://discord.com/channels/${interaction.guild.id}/${event.channelId}`);
          
          components.push(new ActionRowBuilder().addComponents(button));
        }
      }
      
      const messageContent = roleToMention ? `${roleToMention}` : null;
      
      return await interaction.editReply({ 
        content: messageContent,
        embeds: [embed],
        components
      });
    }
    
    // If only one result, use it directly
    // If multiple results, use the first one (most popular)
    const selectedContent = results[0];
    
    // Get full details
    let details;
    if (selectedContent.type === 'movie') {
      details = await getMovieDetails(selectedContent.id);
    } else {
      details = await getTVShowDetails(selectedContent.id);
    }
    
    // Build the announcement embed
    const embed = new EmbedBuilder()
      .setColor('#FF6B9D')
      .setTitle(`⏱️ Starting Timer Now!`)
      .setDescription(`**${details.title || details.name}**${details.tagline ? `\n*${details.tagline}*` : ''}\n\nGet ready - timer starting!`)
      .setFooter({ text: `Hosted by ${interaction.user.username}` })
      .setTimestamp();
    
    // Add poster if available
    if (details.poster_path) {
      embed.setThumbnail(`https://image.tmdb.org/t/p/w500${details.poster_path}`);
    }
    
    // Add fields
    const fields = [];
    
    // Runtime
    if (details.runtime) {
      fields.push({ 
        name: '⏱️ Runtime', 
        value: formatRuntime(details.runtime),
        inline: true
      });
    } else if (details.episode_run_time && details.episode_run_time.length > 0) {
      fields.push({ 
        name: '⏱️ Episode Length', 
        value: formatRuntime(details.episode_run_time[0]),
        inline: true
      });
    }
    
    // Release year
    const year = details.release_date?.split('-')[0] || details.first_air_date?.split('-')[0];
    if (year) {
      fields.push({ 
        name: '📅 Year', 
        value: year,
        inline: true
      });
    }
    
    // Overview (truncated)
    if (details.overview) {
      const truncatedOverview = details.overview.length > 200 
        ? details.overview.substring(0, 197) + '...' 
        : details.overview;
      fields.push({ 
        name: '📖 Overview', 
        value: truncatedOverview
      });
    }
    
    // Custom message from host
    if (customMessage) {
      fields.push({ 
        name: '💬 Host', 
        value: customMessage
      });
    }
    
    embed.addFields(fields);
    
    // Add buttons
    const components = [];
    const buttons = [];
    
    // TMDB link
    const tmdbUrl = selectedContent.type === 'movie' 
      ? `https://www.themoviedb.org/movie/${selectedContent.id}`
      : `https://www.themoviedb.org/tv/${selectedContent.id}`;
    
    buttons.push(
      new ButtonBuilder()
        .setLabel('View on TMDB')
        .setStyle(ButtonStyle.Link)
        .setURL(tmdbUrl)
    );
    
    // Voice channel button if event has a voice channel
    if (event.channelId) {
      const voiceChannel = interaction.guild.channels.cache.get(event.channelId);
      if (voiceChannel && (voiceChannel.type === 2 || voiceChannel.type === 13)) { // Voice or Stage
        buttons.push(
          new ButtonBuilder()
            .setLabel('Join Voice Channel')
            .setStyle(ButtonStyle.Link)
            .setURL(`https://discord.com/channels/${interaction.guild.id}/${event.channelId}`)
        );
      }
    }
    
    if (buttons.length > 0) {
      components.push(new ActionRowBuilder().addComponents(buttons));
    }
    
    const messageContent = roleToMention ? `${roleToMention}` : null;
    
    await interaction.editReply({
      content: messageContent,
      embeds: [embed],
      components
    });
    
  } catch (error) {
    console.error('[Timer Remind] Error executing remind command:', error);
    
    if (interaction.deferred) {
      // editReply() can't make an already-public deferred reply ephemeral, so
      // delete the public placeholder and send the error as a followUp instead.
      await interaction.deleteReply().catch(() => {});
      await interaction.followUp({
        content: '❌ An error occurred while creating the timer reminder.',
        ephemeral: true
      });
    } else {
      await interaction.reply({
        content: '❌ An error occurred while creating the timer reminder.',
        ephemeral: true
      });
    }
  }
}
