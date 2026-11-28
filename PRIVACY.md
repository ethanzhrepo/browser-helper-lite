# Privacy Policy

Browser Helper Lite is an AI assistant in Chrome's side panel. It works with the model provider and API key you configure. This policy covers the extension as published on the Chrome Web Store and on GitHub.

Effective: 2026-11-28

## The short version

- The developer runs no server for this extension and receives none of your data: no account, no analytics, no telemetry, no ads.
- Your settings, API keys and conversations are stored in your browser.
- What leaves your device goes to services **you** choose (your model provider, your search provider), because the feature you used needs it. The sections below list every case.
- Nothing is sold, and nothing is used for advertising, credit or lending decisions, or any purpose other than the features you use.

## What is stored on your device

Settings, model connections and their API keys, conversations, pages you attach, pictures kept for the replay, parts of pages you mark, installed skills, watches and site rules. They stay in the extension's storage in your browser. API keys are never exposed to web pages. Deleting a conversation erases its messages and the pages attached to them; Settings › Data erases everything. An export is encrypted with a password you choose (AES-256-GCM, key from PBKDF2-SHA-256), and API keys are exported only in an encrypted file.

## What is sent, and to whom

**Your model provider** (the one you configure, for example OpenAI, Anthropic, Google, DeepSeek or any OpenAI-compatible service, including one on your own machine): your messages, and the content of the pages the assistant reads for your request (text, page addresses and titles, and screenshots when it needs to look at a page). Screenshots are not taken by themselves on sign-in, account or payment pages. Requests to OpenAI set `store: false`. Your provider's own privacy policy applies to what it receives.

**Your country or region** goes to the model with each request, for prices, shops and buying advice. By default it is the country of your IP address: the extension asks api.country.is (or Cloudflare's trace page, when that does not answer) at most every 12 hours, and that service sees your IP address. Choose a country under Settings › Language, or choose not to tell the model, and nothing is looked up.

**Web search** sends the query to the search provider you choose: a search page opened in a tab (Google, Bing or DuckDuckGo), a search API you add a key for (DeepSeek, Cloudflare, Tavily, Brave, Exa), or your model's own search. With DeepSeek search, public pages the assistant only needs to read are fetched by DeepSeek, so their addresses go to DeepSeek (turn it off under Settings › Search). Sending the first 128 characters of your message with each search is off unless you turn it on.

**Voice input** is transcribed by the speech-to-text model you configure or, without one, by Chrome's built-in speech recognition, which Google provides. Replies read aloud use your system's voices, on your device.

**Product pictures** in a reply are fetched by the extension, without cookies and without saying which page they came from, and only from an address that was on a page the assistant read. The picture's server sees that request, as it does when you open the product's page.

**Skills** you install from an address are fetched from that address without cookies.

**Pages the assistant opens or acts on** receive what any visit sends, as when you open them yourself: on forums and social media the assistant reads in a tab, signed in as you. A like, a vote, a follow or a post always asks you first. Site access is granted by you, per site or for all sites, and can be revoked under Settings › Site access or in Chrome.

**Watched pages** are opened in a background tab and read like any page the assistant reads; their text goes to your model when the watch starts and whenever the part of the page it depends on changes. Watches end after 30 days, and by default when you close the tab they were set up in or quit Chrome. A single look ("check this in 10 minutes") reads the page once at its time, and is removed after telling you the answer.

**Update check** (copies installed from GitHub only): once a day the extension asks GitHub for this project's latest release number. The request carries nothing about you, and you can turn it off under Settings › About. Copies installed from the Chrome Web Store are updated by Chrome and never make this request.

## Permissions

The extension asks Chrome for site access at run time, per site or for all sites, and only reads or acts on a page for a request you make or a watch you set up. When it uses Chrome's debugger API to send real mouse and keyboard input, Chrome shows a "started debugging this browser" bar.

## Children

The extension is not directed at children under 13.

## Changes

Changes to this policy are published in this file, with a new effective date. The history is in the repository's commit log.

## Contact

Open an issue at https://github.com/ethanzhrepo/browser-helper-lite/issues. Report security problems privately as described in [SECURITY.md](SECURITY.md).
