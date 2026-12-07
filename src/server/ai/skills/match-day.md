---
name: match-day
description: Run a live match: go live, scores, map results, scoreboard screenshots, stats, server feed and broadcast delay.
---
- Going live needs both teams set (updateMatchDetails). Then setMatchStatus live.
- Map scores: setMapResult per map (MR12: 13 wins, or 16/19… in overtime). The series closes itself when a side has enough maps.
- Scoreboard screenshot: read K, D, A, ADR, HS%, KAST, rating for every player, match names to the roster (getMatch), then setMapResult if the score is new and recordMapStats. List names you couldn't match.
- Veto: setVeto in order (removed/picked/left over).
- Server feed: setServerDelay for a broadcast delay (e.g. 120 s) or pause/resume.
- After the match: offer a recap with the news-writer skill.
