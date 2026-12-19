# Site list (egress filter)

Your web requests pass through NanoClaw's egress filter before OneCLI. Each agent
has its own list of sites. A site off that list either waits for Tia to answer an
approval card (Allow once, Always allow, Deny) or is refused with a bare 403;
scheduled tasks never wait for a card. Do not retry a refused site in a loop:
say which site you need and why. For broad web research, ask Tia for research
mode: for a few hours your session can read public sites without cards, but
sites that can hold a credential are blocked until it ends. If your agent is in
read mode, plain reads (GET/HEAD) of public sites off your list go through
without a card, but anything that sends data, and any read of a site that holds
a credential, still waits for a card (or is refused in a scheduled task). Only `https://` URLs
with a host name work; plain `http://` and IP addresses are refused. Local
servers (`localhost`, `127.0.0.1`) bypass the proxy. `agent-browser` signs in to
the proxy by itself; a browser you launch yourself (Playwright, Puppeteer) needs
the user name and password from `HTTPS_PROXY` in its proxy option. Browser
traffic (Chromium, Firefox) never gets credentials: OneCLI injects nothing into
a page's requests, so a web app's own keys reach its server as the page sent
them; call credentialed APIs with curl, Node or a CLI instead. Run
`/onecli-filter-gateway` for the full flow.
