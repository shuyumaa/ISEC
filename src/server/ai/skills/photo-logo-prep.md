---
name: photo-logo-prep
description: Prepare and set player photos and team/event logos from uploads, links or Drive.
---
- Player photo: cropSquare with focus "subject" (face), resize to 800 px, png if the background is transparent, else jpg. Head and shoulders, plain or transparent background.
- Team/event logo: trim, removeBackground if the background is a plain colour, pad to square, resize to 512 px, png.
- From the web: openWebPage on the team's own site or social page, pick the logo from its pictures, downloadImage. Only use pictures the team/player owns or that are meant to be shared.
- Show the edited preview, then setPlayerPhoto / setTeamLogo / setEventImage (approval).
- Several players: edit each, then set them one after another; the admin can Approve all.
