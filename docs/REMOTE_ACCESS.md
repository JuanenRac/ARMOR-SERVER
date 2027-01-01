# Using the server from outside the house

The server can be reached from the Internet only through ONE door: a reverse proxy with a valid TLS certificate (the `tls` profile of ARMOR-DEVOPS). The broker and the nodes are never published. What the server adds for that case:

| Setting | Meaning | Default |
|---|---|---|
| `ARMOR_TRUST_PROXY` | Which proxies in front of the server may say who the client is (a number of hops, addresses, subnets or `uniquelocal`). Without it every request looks like the proxy's own and everything counts as local | off |
| `ARMOR_LOCAL_NETWORKS` | Address ranges that count as the house | the private ranges and the loopback |
| `ARMOR_VPN_NETWORKS` | Ranges of the VPN, which count as the house too | none |
| `ARMOR_TOTP_REQUIRED` | `off`: the second factor is asked of who turned it on; `remote`: also required from outside (a person without it must set it up from inside first); `always` | `remote` |
| `ARMOR_REMOTE_SESSION_TTL_MS` / `ARMOR_REMOTE_IDLE_MS` | Life of a session that came from outside, and how long it may sit unused | 12 h / 30 min |
| `ARMOR_ELEVATION_MS` | How long a new proof of identity lets critical actions through | 5 min |
| `ARMOR_REMOTE_POLICY` | `full`, `operate` (no administering from outside) or `view` (only looking) | `operate` |

By default, from outside the house a session needs the second factor and can operate the alarm and look, not administer. An installation reached from outside that relied on the earlier defaults sets `ARMOR_REMOTE_POLICY=full` and `ARMOR_TOTP_REQUIRED=off`.

## What a session from outside gets

* **Its origin is recorded** (local or remote, the address, the browser) and shown in `GET /api/v1/studio/sessions`, where the person ends the ones they do not know (`DELETE /api/v1/studio/sessions/:id`, `POST /api/v1/studio/sessions/end-others`). Changing the password or the second factor ends the others.
* **It is shorter and idle-limited** (see the table).
* **Critical actions need a new proof** (`POST /api/v1/studio/elevate` with the password, or a code when the second factor is on): managing users and PINs, starting a firmware update, reading the token of a node. Inside the house nothing more is asked.
* **The root console asks for the second factor:** unlocking it from outside takes the password and a code of the app (or a recovery code); an account without a second factor cannot unlock it from there (`403 totp_setup_required`), and an unlock made inside the house does not serve outside. The security setting `remote.console_second_factor` (on by default) can be turned off.
* **The policy** can close administering (or everything but looking) to remote sessions: the answer is `403 { code: "remote_policy", needs: "vpn" }`. What counts as administering is read from the routes themselves: every route that asks for an administrator is closed from outside under `operate` (settings, connection, history, files, secrets), except the few that operate the house (the alarm command, switching a circuit, the arming modes), and under `view` all of them. A route added later is closed the same way. The security setting `remote.gate_by_route` (on by default) can be turned off from the house to go back to the older list of paths.

## The second factor

`POST /api/v1/studio/totp/setup` (with the password) answers the secret and an `otpauth://` address for a QR; `POST /api/v1/studio/totp/enable` with the first code turns it on and answers ten recovery codes, shown once. The next sign-in answers `200 { totp_required, challenge }` and no cookie; `POST /api/v1/studio/session/totp` with the challenge and a code (or a recovery code, once) gives the session. A code is accepted once (no replay in its thirty seconds); five wrong ones make the next tries wait. The secret is kept encrypted, the recovery codes only as hashes. An administrator can turn it off for somebody who lost both (`DELETE /api/v1/users/:id/totp`).

## Checking the set-up

`GET /api/v1/remote/check` (administrator) says what the server sees of the request: the address, local or remote, the protocol, whether the cookie is Secure, the proxy setting and the policy. Open it from a phone on mobile data before relying on any of this.

## Trusted phones

With `client.trusted_devices` on (Studio, Security; off by default) a phone can hold a key pair that never leaves it and renew its session without the password and the code: it registers the public half (`POST /api/v1/devices/trust`, once, signed in and, from outside the house, after proving itself again), and later asks `POST /api/v1/devices/trust/challenge` for a one-time value and answers `POST /api/v1/devices/trust/session` with its signature. The session lasts `client.trusted_session_h` hours (72 by default). A stolen phone is ended with `DELETE /api/v1/devices/trust/{id}` (the person, or an administrator) and removing the user ends all of theirs; ending a phone does not end the sessions it already opened, which follow the normal limits.

## Opening the port to the Internet

This concerns a server that listens on the network (`ARMOR_HOST` is not the loopback) and receives requests that reach its port itself. A server on the loopback behind a reverse proxy (the door described above), and every request that arrives through the proxy named in `ARMOR_TRUST_PROXY`, are not touched. If the router forwards port 18080 to the server, turn on the Studio option `network.public_access` (Configuration > Security; **off by default**, and turning it on asks for a new proof of identity). While it is off every request from outside the house and the VPN is answered `403 public_access_off`; requests from the house are never touched.

With it on, a request from outside is still refused unless:

* it came over TLS, with the server's own certificate (`TLS_CERT_PATH`, `TLS_KEY_PATH`): otherwise `403 tls_required`;
* the server has strong secrets and its own TLS: a control token of at least 32 characters, a sign-in password of at least 12 and a Secure cookie: otherwise `403 public_access_unsafe` with the reasons in `problems` (`tls_missing`, `control_token_short`, `password_short`, `cookie_not_secure`).

An address that fails to sign in `ARMOR_PUBLIC_LOGIN_ATTEMPTS` times (5 by default, 3 to 20) inside `ARMOR_PUBLIC_LOGIN_WINDOW_S` seconds (900 by default) is answered `429 public_login_locked` with `Retry-After` until the oldest failure leaves the window; another address is not affected. Every refusal is recorded in the audit trail. The checklist to follow before opening the port is in the ARMOR-DEVOPS guide `PUBLIC_ACCESS.md`.

The WebSockets (`/api/v1/events` and `/api/v1/panel/events`) are gated like every request: from outside the house they are closed unless `network.public_access` allows it.
