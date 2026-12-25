# swimmap

An unofficial live map of flights and air traffic management in the US, at **https://swimmap.iyoiyo.studio**.

It shows aircraft, filed routes, restrictions, reroutes, flow areas and airport configurations, from the TFMS messages that [swimdump](https://github.com/kylemcdonald/swimdump) receives. Past messages can be downloaded at https://swimdump.iyoiyo.studio.

## Terms of use

- This is not an FAA product, and what it shows is not FAA data. The messages were received through a SWIM subscription, then filtered and processed. The FAA does not run, endorse or vouch for this map.
- It must not be used for navigation or any other operational purpose, or as the sole source for anything related to aviation safety, law enforcement or a court case.
- Aircraft on the FAA's [LADD](https://www.faa.gov/pilots/ladd) list are left out. If you show or pass on anything from here, you must also leave out the aircraft on the current list.

## How it works

- `server/tail.js` has no subscription of its own. It follows the files that swimdump's collectors append to every two seconds on the same server, so it cannot disturb them, and after a restart it catches up with what it missed.
- `server/state.js` parses the messages and keeps the current picture in memory, with a snapshot on disk every five minutes. It makes two views: the public one, and the full one.
- `server/index.js` serves the page and pushes changes over a WebSocket once a second. Each view is compressed once for all its viewers.
- `public/` is the page: plain JavaScript and MapLibre GL.

## Aircraft on the LADD list

- The filtering is done on the server. The public view, the flight details and the message feed never contain a listed flight, so there is nothing hidden in the page.
- A flight is withheld when its call sign is on the list, also with a prefix (`LN123AB` is `N123AB`) or other padding, or when its messages name a listed aircraft. It stays withheld when it changes its call sign. Listed flights are also cut out of flow messages, and an advisory that names one is withheld.
- `swimmap-ladd.timer` gets the list from [FAA-LADD-Archive](https://github.com/Jxck-S/FAA-LADD-Archive) once a week, on Wednesday, as new ones appear on Tuesdays. When that fails it tries again every hour. A list that has lost more than 5% of the names is refused, because an incomplete one would show listed aircraft. The map uses a new list within a minute.
- Without a list, or with one older than 43 days, the public sees no flights at all.
- "LADD only" and "All flights" need a password, which the server checks. It is for the operator: the FAA's terms do not allow showing listed aircraft to others, except as their owners direct. A session lasts 12 hours, and guesses are limited.

## Running it

You need a server that runs swimdump, and a domain on Cloudflare.

1. Get the reference data, with the date of a current [NASR cycle](https://www.faa.gov/air_traffic/flight_info/aeronav/aero_data/NASR_Subscription/): `npm install && npm run build-ref -- 26_Nov_2026`.
2. On the server, create `/etc/swimmap/map.env`, readable only by root:
   ```
   PASSWORD_HASH=...     # the output of: node scripts/hash-password.mjs < file-with-the-password
   SESSION_SECRET=...    # openssl rand -hex 32
   ```
3. Set `SITE` in `deploy/swimmap.service` to your domain.
4. Run `deploy/deploy.sh user@host`. It installs the services and opens the web ports to Cloudflare's addresses only.
5. Add a proxied DNS record for the server, with the SSL mode "Full".

Locally: `SPOOL_DIR=... npm start`, then http://localhost:8760. Fetch the LADD list first with `npm run ladd`. Without it no flights are shown.

Logs: `journalctl -u swimmap -u swimmap-ladd -f`. Tests: `npm test`.

## License

MIT. Map tiles by [CARTO](https://carto.com/attributions), data by [OpenStreetMap](https://www.openstreetmap.org/copyright). Airports, fixes and boundaries are from the FAA's NASR subscription and [OurAirports](https://ourairports.com/data/).
