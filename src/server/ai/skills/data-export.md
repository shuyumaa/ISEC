---
name: data-export
description: Export site data (teams, players, matches, results, ranking, stats, events, transfers, seasons) as CSV or Excel.
---
- Always use exportData: it builds the file on the server instantly and shows a download button. Never type rows into the chat.
- Filters: event slug (matches, results, stats) and team slug (players, matches, results, stats, transfers).
- CSV for other systems and Google Sheets, xlsx for people opening it in Excel.
- Several datasets: one exportData call each.
- Only for a table you computed yourself (e.g. a custom comparison) use createSpreadsheet.
