---
name: roster-import
description: Turn a spreadsheet, CSV or Google Form of team/player sign-ups into teams and players on the site.
---
1. Read the source fully (readFile with startRow paging, or googleDriveRead). Note the header row and how many data rows there are.
2. Map columns: team name, tag, school, country/region, coach; player nickname, real name, role, Steam ID, in-game name. Say which columns you couldn't map.
3. Check what already exists (listTeams, search). A team or player that already exists is updated or skipped, never duplicated. Match players by Steam ID first, then nickname.
4. Tags: 2–4 letters/digits, unique. Make one from the team name if missing. Country/region: ISO code (TW → Chinese Taipei).
5. Create all new teams in ONE createTeams call, then all players in ONE createPlayers call (team slugs from step 5's result). Roles default to Rifler.
6. Report: created, updated, skipped (with reason), and rows that failed.
