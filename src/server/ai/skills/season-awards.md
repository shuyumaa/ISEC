---
name: season-awards
description: Pick a season's top players and team of the season from real stats, and save the awards.
---
1. Agree the date range (season start–end) and minimum maps (default 10).
2. getPlayerStats for the events in that range (listMatches to find them), sorted by rating; cross-check K/D, ADR, maps played and big-event results.
3. Propose a top 10 with one-line notes based on numbers (e.g. "1.24 rating over 31 maps, MVP of Winter Open"), and a team of the season from getRanking and titles.
4. After the admin agrees, saveSeason (published false unless told to publish).
