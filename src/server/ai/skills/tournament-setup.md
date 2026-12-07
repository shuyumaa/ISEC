---
name: tournament-setup
description: Set up an event end to end: details, attending teams, bracket or schedule.
---
1. createEvent with name, tier, dates, time zone (default Asia/Shanghai), location or online.
2. Add the attending teams (updateEvent teams). Check every team exists first.
3. Format:
   - Two groups of 8 in double elimination + playoffs: createBracket (seed the upper quarter-finals if seeds are known). Matches already scheduled by hand are linked, not duplicated.
   - Swiss: set the Swiss stage prefix and win/loss limits on the event, then scheduleMatches round by round.
   - Anything else: scheduleMatches in one call.
4. Times are event-local (YYYY-MM-DDTHH:mm). Space matches by the format: Bo1 ~1h, Bo3 ~3h, Bo5 ~5h.
5. Finish with a short summary: matches created per day and anything still TBD.
