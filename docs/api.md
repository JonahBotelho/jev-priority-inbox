# Inbox and account portal API

Test the versioned `/v1` endpoints in [Swagger UI](https://jev-priority-inbox-api.onrender.com/doc/) or download the [OpenAPI definition](https://jev-priority-inbox-api.onrender.com/openapi.json). For authenticated requests, execute `POST /v1/auth/login` in Swagger UI so the browser can send the session cookie.

The public inbox reads JSON under `/v1` without cookies. Resend submits signed delivery events to a separate POST endpoint. The private portal uses session cookies and a separate set of routes.

API errors return `application/json` with an `error` message. Authenticated classification errors may also include a signed `receipt`. Unknown API paths and unsupported methods return JSON `404`. Malformed JSON returns `400`, oversized bodies `413`, and unsupported encodings `415`. Successful `204` responses have an empty body. Both `/doc/` and `/api-docs/` serve the same OpenAPI definition and locally bundled Swagger UI.

The inbound webhook acknowledges accepted, duplicate and unrelated signed events with `200` and `{"status":"ok"}`.

## GET /v1/health

Returns `200` with `{"status":"ok","storage":"postgresql"}` after the API opens PostgreSQL and initializes its schema. The liveness response precedes the write to the global traffic counter.

## GET /v1/priority

Returns an inbox snapshot. Each card has a stable ID, a confirmed tier, a subject, a message preview, and its arrival time in UTC. The client displays local time. The following is an abbreviated example.

```json
{
  "cards": [{
    "id": "example-id",
    "tier": "Emergency",
    "subject": "Checkout is down",
    "preview": "Payments are failing for every customer right now.",
    "receivedAt": "2026-11-20T18:10:00.000Z"
  }],
  "routineCount": 2,
  "processing": { "pending": 0, "failed": 0 },
  "reviewAvailable": true
}
```

Emergency comes first, then Urgent. Within a tier the API orders by descending priority score, then newer arrival time and stable ID. Both priority cards and the Routine count cover unhandled, completed decisions with stored Jev probabilities for the active public mailbox.

Opening **Lower-priority emails** requests `GET /v1/priority?include=routine`. This adds `routineMessages` to the same snapshot. Each entry contains only `id`, `subject` and `receivedAt`, ordered by newest arrival then stable ID. The API tries to recover missing titles from Resend at startup. A `null` subject means the title is still unavailable. The default response includes only the count for this group.

`pending` includes in-flight reviews. When Resend is active, the snapshot includes `receivingAddress` and only that mailbox's decisions. An open, visible live inbox refreshes every 30 seconds when idle and every 1.5 seconds during review. Returning to the tab refreshes it immediately. Failed deliveries become eligible for a new review when the configured API restarts. Reads incur no inference calls.

## POST /v1/inbound

Resend sends an `email.received` event as raw JSON with the `svix-id`, `svix-timestamp`, and `svix-signature` headers. Render verifies the signature and timestamp, checks the SMTP envelope's `received_for` list, and commits the provider email ID and arrival time to PostgreSQL before responding. A duplicate ID is acknowledged without adding another job.

The route returns `200` for an accepted delivery, a duplicate, or an unrelated signed event. It returns `401` for failed verification, `400` for invalid delivery metadata, `415` for an unsupported body type, and `503` if Resend is unconfigured or the database write fails. A `200` acknowledges receipt. Jev classification completes asynchronously.

## Account portal

Browser requests to these routes use `credentials: 'include'` and the configured frontend origin. Registration and login issue an eight-hour signed HttpOnly cookie. HTTPS deployments set Secure, SameSite=None and Partitioned. The API checks the session and current user role in Neon for every protected request. Missing or expired sessions return `401`. A normal user's request to the administrator directory returns `403`.

The API validates the session, calls Jev and returns the result before persisting usage. Both classifier endpoints provide a signed receipt, including for failed attempts. The server retries failed saves. Clients can retain the receipt and submit it to `POST /v1/demo/receipts` until acknowledged. Inserting the unique result ID and incrementing usage share one transaction, so retries count once. Receipt acknowledgements and usage lookups are free. The UI receives the saved count through acknowledgement response headers. The 20th saved call exhausts the allowance and subsequent calls continue.

On the demo relay, `Server-Timing` reports session validation under `session` and the TypeSafe call under `jev`. Classification history reads count at request time. Editing or deleting a classification commits its usage increment together with the change.

| Route | Access and behavior |
| --- | --- |
| `POST /v1/auth/register` | Send JSON with `email` and `password`. Creates a regular user and a session, returning `201` with ID, email and role. Duplicate and reserved addresses return `409`. |
| `POST /v1/auth/login` | Send the same fields. Returns the signed-in account. |
| `GET /v1/auth/me` · `POST /v1/auth/logout` | Read the signed-in account or revoke the session and clear its cookie. |
| `POST /v1/classify` | Signed-in users submit `subject` and `text`. JSON includes `id`, `tier`, `score`, `model`, `provider`, `durationMs` and `receipt`. Invalid input returns `400`. A provider failure returns `502` and a missing classifier returns `503`. Authenticated failures also include a receipt. |
| `POST /v1/demo/inference` | Send `subject` and `text` to the authenticated Jev relay. It returns `{ inference, signature }` as soon as TypeSafe responds. The inference contains an ID, account ID, timestamp, model, probabilities, duration and available input/output token counts. Invalid input returns `400`, a provider failure `502` and missing configuration `503`. |
| `POST /v1/demo/receipts` | Send the signed inference response under the same account. A `204` confirms usage and history are durable and returns usage headers. Replays are free and count the original inference once. An invalid receipt returns `400` and a failed save returns `503`. |
| `GET /v1/usage/me` · `GET /v1/classifications` | Return the caller's server-tracked consumption (`requests`, `freeLimit: 20`, `remainingFreeCalls`, `limitExceeded`, `warning`, `successful`, `lastRequest`, and `netlifyCreditBalance`), or their latest 50 non-deleted successful decisions. Usage lookups are free. Responses with a confirmed total include `X-API-Usage-Count`, `X-API-Free-Limit`, and `X-API-Limit-Exceeded`. |
| `PUT /v1/classifications/:id` | Update the `tier` (`Emergency`, `Urgent`, or `Routine`) of one of the caller's own saved classifications. Returns `200` with the updated record, `400` for an invalid UUID or tier, `401` if unauthenticated, `403` if owned by another user, or `404` if missing or deleted. |
| `DELETE /v1/classifications/:id` | Soft-delete one of the caller's own saved classifications so it no longer appears in `GET /v1/classifications` while preserving usage audit records. Returns `204`, `400` for an invalid UUID, `401` if unauthenticated, `403` if owned by another user, or `404` if missing or already deleted. |
| `GET /v1/admin/dashboard` | Administrators see each versioned API operation and its completed request count, including zero-traffic routes, health probes, authentication and errors. Parameter values share one route total. A refresh appears in the next snapshot. Documentation, preflight and unknown routes are outside the API totals. The user table shows account IDs, emails, roles, registration dates and counted functional requests. |

`GET /v1/usage/me` also includes `netlifyCreditBalance`, shared across signed-in accounts. It contains the last observed balance as an exact decimal string (`remaining`) and its timestamp with time zone (`checkedAt`), or is `null` until the first manual check. Submitting a classification updates the caller’s request statistics. The team balance changes when a maintainer records a new reading from Netlify.
