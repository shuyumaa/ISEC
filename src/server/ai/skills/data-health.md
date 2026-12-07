---
name: data-health
description: Audit the site for gaps and mistakes (missing photos/logos, short rosters, TBD matches, duplicates) and offer fixes.
---
Check and report, grouped, with counts:
- Teams without a logo or school; teams with fewer than 5 starters (getTeam).
- Players without a photo, team, role or country/region; possible duplicates (same Steam ID, or near-identical nicknames).
- Upcoming matches in the next 3 days with a TBD side or no stage (listMatches status upcoming).
- Completed matches with no map scores or no player stats.
- Events with no teams, or ongoing events past their end date.
Then offer the fixes as one batch (the admin approves each change).
