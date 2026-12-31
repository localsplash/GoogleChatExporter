# Google Chat Export

Read, search and export your own Google Chat messages for any date range, as JSON.

Run it on your own computer, or host it on your own domain for your organization. It needs
Node.js 22 or newer and has no other dependencies.

Not affiliated with or endorsed by Google.

## 1. Set up Google Cloud

You need a Google Workspace account and a Google Cloud project that belongs to your organization.

1. Enable the **Google Chat API**, then fill in its **Configuration** tab. Chat requests fail without it.
2. In **Google Auth Platform > Audience**, choose **Internal**, so that only people in your
   organization can sign in. An External app that uses these permissions has to go through
   Google's verification.
3. In **Google Auth Platform > Clients**, create a client of type **Web application**.
4. Add an authorized redirect URI. It must match exactly:

   | Where you run it | Redirect URI |
   |---|---|
   | Your computer | `http://localhost:8765/oauth/callback` |
   | Your domain | `https://chat.example.com/oauth/callback` |

## 2. Add your settings

Copy `.env.example` to `.env` and fill it in:

| Setting | What it is |
|---|---|
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | From the client you created |
| `ALLOWED_DOMAINS` | Workspace domains that may sign in, such as `example.com`. Required when hosting |
| `BASE_URL` | The address people open, such as `https://chat.example.com`. Leave empty on your computer |
| `PORT` | Port to listen on. Default: 8765 |
| `HOST` | Leave empty on your computer or behind a proxy on the same server. Use `0.0.0.0` in a container or on a hosting service |

You can also set these as environment variables, which take priority over `.env`.

## 3. Run it

    node server.js

Open http://localhost:8765, or your `BASE_URL`, and sign in.

## Hosting on your own domain

- **HTTPS is required.** The app itself speaks plain HTTP, so put it behind a reverse proxy or a
  hosting service that provides the certificate.
- **The proxy must pass on the original `Host` header.** Requests for any other host name are refused.
- **Run one copy, as a long-running process.** Sign-ins are kept in memory, so serverless platforms
  and multiple copies won't work, and people sign in again after a restart.
- `/healthz` returns `ok`, for health checks.

Caddy sets up the certificate and the `Host` header for you:

    chat.example.com {
        reverse_proxy 127.0.0.1:8765
    }

With nginx, add this next to `proxy_pass`:

    proxy_set_header Host $host;

## Security and privacy

- Access is read-only, and limited to conversations the signed-in person is in.
- Messages and searches pass through the server and are never stored or logged by the app.
- Google tokens stay in the server's memory and are never sent to the browser. Sign-ins last 12 hours.
- Signing out revokes the app's access to that Google account, including on other devices.
- Whoever runs the server could technically reach the chats of people signed in to it. Host it
  somewhere you trust, and limit who can log in to that machine.
- Exported files contain private conversations. Store them with care.
- Never commit `.env`. If your client secret is ever exposed, replace it in Google Cloud.

Found a security problem? Please report it privately through the repository's **Security** tab,
not in a public issue.

## Good to know

- **Search** is done by Google, so only the matches are sent to your browser, 100 at a time. It covers
  the conversations you select, or all of them if you select none. Put a phrase in quotes to keep
  its words together. No permissions are needed beyond those the app already asks for.
- Google's search leaves out conversations you muted, messages posted by apps, and people you
  blocked. To search those, use **Get messages**, then filter what was loaded.
- **Show full thread** under a match loads just that thread, including messages outside your dates.
  Downloads still hold only the matches.
- The download icon at the top right appears once messages are loaded. It saves everything loaded as
  JSON, whatever you typed in the filter.
- **Open in Chat** next to a message opens it in Google Chat, in the Google account your browser uses
  by default. Google's API has no link for a message, so the app builds one in the
  format Chat's own links use. Google doesn't document that format, so it could change.
- The conversations and dates of your last search are remembered in your browser, and are selected
  again next time you open the app.
- The link icon next to **Search** copies a link to the selected conversations, dates and search. See [Links](#links).
- Dates use your browser's time zone. The end date is included.
- Attachments are listed by name. The files themselves are not downloaded.

## Links

A link holds the criteria after the `#`, so you can also write or edit one by hand:

    https://chat.example.com/#q=budget&spaces=AAAA1234,BBBB5678&days=30

| Part | What it sets |
|---|---|
| `q` | Words to search for. The search runs when the link opens |
| `spaces` | Conversation IDs separated by commas, or `all` |
| `days` | The last so many days, counted from the day the link is opened |
| `from`, `to` | Fixed dates instead, such as `2026-01-31` |
| `filter` | Text to filter by after **Get messages**, instead of `q` |
| `deleted` | `1` to include deleted messages with **Get messages** |

Changing the part after the `#` in an open page changes the search there. Whatever the link leaves
out stays as it is, so `#q=invoice` searches the same conversations and dates for another word. In a
new tab, that means the ones from your last search in that browser, whether you started it yourself
or from a link.
**Get messages** never starts by itself, because it can load a lot.

A link contains search words and conversation IDs, but no messages. Whoever opens it signs in and
sees only what their own account can. The part after the `#` is not sent to the server, but it does
stay in your browser's history.

## Tests

    npm test

The tests run against a simulated Google, so they need no credentials.

## License

[MIT](LICENSE)
