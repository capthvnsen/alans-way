# The official Hermes chat replaces our own chat interface

Open Alan had its own chat interface for Hermes, plus a combined Hermes and Telegram view. On 2026-12-10 we decided to switch both off and show the official Hermes Desktop page, unchanged, as a bot's Hermes chat, with Telegram as the only other view. The owner wants each bot to have one thread that is the same in Open Alan, Hermes Desktop and the Hermes phone app, with no context for the user to manage; the official page gives that for free, and Hermes only lets outside clients write into a narrow set of conversations, which our own interface kept running into.

## Considered Options

- **Our own interface over the Hermes API** (built, then dropped): it could not write into ordinary Hermes Desktop conversations, so its thread never matched the phone app.
- **Our own interface over the Hermes Desktop socket**: it could reach the same thread, but meant tracking a private protocol across Hermes updates.

## Consequences

The chat looks like Hermes, not like Open Alan, and we do not restyle or hide parts of the page. The switched-off code stays in the tree until after the first stable release, then is deleted.
