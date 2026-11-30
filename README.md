# Jev Priority Inbox

The [public inbox](https://jev-priority-inbox-client.onrender.com/) shows Emergency and Urgent emails reviewed by Jev. Expand a priority email to read its preview. Below them, **Lower-priority emails** shows the Routine count. Expand the group to see subjects and arrival times, newest first. At startup, the API [recovers missing subjects](src/server/application/RoutineSubjectRecovery.ts) from verified Resend deliveries. Older emails show **Subject unavailable** while their titles are missing.

The same reader displays fictional samples by default and real deliveries to `priority@ionooambea.resend.app` when Resend is configured. The address panel identifies the active source.

The mini PC can add a public one-sentence summary to every newly reviewed email, including Routine mail. Jev's priority appears immediately. Open an email or the lower-priority group to read its summary when ready.

## Mini PC summaries

Qwen reads the full cleaned body of each reviewed email. For long messages the worker collects notes from every section, then summarizes those notes into one sentence. Jev still classifies the first 10,000 characters. Long jobs renew their lease between model calls.

The Admin dashboard shows **Local model usage** below endpoint statistics. **Qwen calls** counts inference attempts from the instrumented worker, including failures and each pass over a long email. The mini PC saves its counter and reports it on job claim and completion. **Emails summarized** counts stored inbox messages with a finished summary, including older summaries. Both totals are independent of user allowances.

Set the same random `SUMMARY_WORKER_SECRET` (at least 32 characters) on the Render API and in the mini PC's private `~/.config/jev-summary/worker.env`. That file also sets `SUMMARY_API_URL=https://jev-priority-inbox-api.onrender.com`. Deploy the API and frontend, then run `systemctl --user enable --now jev-summary-worker` on the mini PC. For unattended operation after logout or reboot, enable user lingering with `loginctl enable-linger "$USER"`.

The [worker](worker/summary_worker.py) uses Python 3 and the [loopback llama.cpp service](worker/jev-summary-model.service) with Qwen2.5-1.5B-Instruct Q4_K_M. Install the script in `~/.local/share/jev-summary/` and both [user units](worker/) in `~/.config/systemd/user/`, then run `systemctl --user daemon-reload`. The worker claims jobs over outbound HTTPS. Completion clears the queued text. Leases last three minutes, jobs expire after 24 hours, and the API removes expired inputs on startup and every minute while running. Existing live decisions retain their original contents.

## Interactive API documentation

Open [Swagger UI](https://jev-priority-inbox-api.onrender.com/doc/) or the [local docs](http://localhost:8000/doc/). Try `GET /v1/health`, then execute `POST /v1/auth/login` with your grading account. The browser keeps the session for protected requests. Both `/doc/` and `/api-docs/` use the same [OpenAPI JSON](https://jev-priority-inbox-api.onrender.com/openapi.json).

## Email classifier demo

Regular users land on the public inbox at `/` after [signing in](https://jev-priority-inbox-client.onrender.com/login) or [creating an account](https://jev-priority-inbox-client.onrender.com/register). Select [**Try the email demo**](https://jev-priority-inbox-client.onrender.com/app) to open the classifier. Administrators land on the [Admin dashboard](https://jev-priority-inbox-client.onrender.com/admin) and can return from the public inbox. The dashboard shows completed requests for every API operation and each registered account’s ID, email and counted usage. Previously untracked traffic is counted from deployment onward.

Enter a subject and message on the left. The browser validates both fields before requesting Jev and shows an input message for blank or whitespace-only text. It calculates the returned priority and immediately adds the result to **Jev’s decision** and **Recent classifications**. **Total response time** measures from submit until the browser has the decision. **Jev response time** measures the relay’s call to TypeSafe. **Open live email inbox** opens the reader for incoming mail. From **Recent classifications**, you can edit a saved entry's priority (`PUT /v1/classifications/:id`) or delete it (`DELETE /v1/classifications/:id`).

A visible demo checks for new history every five minutes. These account reads keep the API available while the demo is on screen. Hidden tabs pause the timer. After a long absence, returning to the demo starts a history read and can wake the free Render API. [History refresh](src/client/DemoHistoryRefresh.ts) · [Visibility tests](tests/demo-history-refresh.test.ts)

Every registered account gets 20 free API calls. Jev results appear before usage and history are saved. The [server retries failed writes](src/server/application/ClassificationRetry.ts) with increasing delays up to 30 seconds. The browser keeps signed result metadata until acknowledged and retries on a timer, reconnect or reload. Saving the history row and incrementing usage share one transaction, so server and browser retries count each inference once. The usage display updates when saving succeeds. At 20 saved calls it shows a warning and service continues. Classification edits and deletions commit together with their usage increment.

Set `INITIAL_ADMIN_EMAIL` and `INITIAL_ADMIN_PASSWORD` together on the API service to create the initial administrator. Use an unused address. Restarts preserve existing accounts and passwords. Public registrations always receive the user role. For another frontend host, set `CLIENT_ORIGIN` to its exact origin. An existing `APP_JWT_SECRET` of at least 32 bytes is supported. Otherwise the API creates a private random signing key in Neon so sessions survive redeploys. Keep credentials and signing keys out of submissions.

## Run locally

Use Node.js 24 or newer and run these commands from the repository root.

```sh
npm ci
cp -n .env.example .env
```

In the server's `.env`, set `DATABASE_URL` to a development PostgreSQL connection string. A local example after running `createdb jev_inbox` is `postgresql://localhost/jev_inbox`. Set `TYPESAFE_API_KEY` for the browser demo and `JEV_FUNCTION_URL` and `JEV_FUNCTION_SECRET` for inbox reviews. Run `npm run dev`, then open `http://localhost:5173`. The API runs on port 8000.

In sample mode the API queues nine fictional deliveries. In receiving mode it queues each verified Resend email ID once. PostgreSQL stores the queue and Jev's decisions. Refreshing the page reads the saved results.

## Connect Neon

1. In the Neon project, choose **Connect**, select the production branch and database, enable **Connection pooling**, and copy the full connection string with its SSL parameters. [Neon connection guide](https://neon.com/docs/connect/connect-from-any-app)
2. In Render, open **jev-priority-inbox-api → Environment** and set `DATABASE_URL` to that string. Choose **Save only** to prepare it for the next deploy.
3. To retain existing mail, take a consistent SQLite backup **before redeploying** the old Render service. Run `npm run import:sqlite -- /path/to/backup.sqlite` with the target `DATABASE_URL` set. The [importer](src/server/infrastructure/SqliteInboxImport.ts) copies public inbox IDs, stored decisions, previews and unfinished jobs. Rerunning skips existing deliveries. Coordinate the final backup with incoming webhooks so deliveries after the backup can be replayed from Resend.
4. Deploy the updated backend. The API applies the [inbox schema](db/priority-inbox.sql) before accepting requests. Verify `/v1/health` reports `storage: postgresql` and `/v1/priority` returns the inbox. Both checks work without sending a test email.

## Connect the Resend inbox

1. Create a Resend API key with permission to retrieve received emails. Store it as `RESEND_API_KEY` on the Render **API web service**.
2. Once this version of the API is deployed, create a Resend webhook for `email.received` at `https://jev-priority-inbox-api.onrender.com/v1/inbound`. Copy its signing secret (`whsec_…`) into `RESEND_WEBHOOK_SECRET` on that same Render service and save and deploy. Netlify uses the separate `JEV_FUNCTION_SECRET` for classification. [Resend webhook verification](https://resend.com/docs/webhooks/verify-webhooks-requests)
3. The client will show the real receiving address. Send one email with a distinctive subject to that address. Check the Receiving tab and the webhook delivery status in Resend, then the public inbox for a priority result. This integration processes webhook deliveries. Emails received before the webhook existed stay available in the Resend dashboard. [Manage received emails](https://resend.com/docs/dashboard/receiving/manage-emails)

The [Resend adapter](src/server/adapters/ResendMailbox.ts) checks the actual delivery recipients, retrieves plain text or converts HTML, and skips attachments. The [inbound integration tests](tests/resend-inbound.test.ts) use simulated providers. Both Resend secrets belong only on the API service.

## Deploy

- **Render API and client.** [render.yaml](render.yaml) configures both services. Set a native `TYPESAFE_API_KEY` on **jev-priority-inbox-api** for the demo. The relay calls `https://api.typesafe.ai/v1/systemone` by default. Keep `JEV_FUNCTION_URL` and `JEV_FUNCTION_SECRET` on the API for incoming mail. The static client uses `VITE_API_URL` and publishes `dist/client`. [TypeSafe API reference](https://docs.typesafe.ai/api/system-one)
- **Storage.** The API uses the server-only `DATABASE_URL` for public inbox receipts and private portal accounts. The [portal schema](db/portal.sql) is applied at startup. The archived connected-mailbox and offline study modules use their own SQLite files.
- **Netlify Function.** [netlify.toml](netlify.toml) deploys [jev-classify](netlify/functions/jev-classify.ts) from `main` to `isa-term-project`. Set the same `JEV_FUNCTION_SECRET` on the function. Netlify AI Gateway supplies `TYPESAFE_API_KEY` and `TYPESAFE_BASE_URL`. Enable AI features, complete a production deploy and allow public access to the production function so Render can reach it. [AI Gateway configuration](https://docs.netlify.com/build/ai-gateway/overview/)
- **Automatic Jev deployments.** The repository owner registers the Netlify SSH public key with read-only access and subscribes the Netlify GitHub webhook to push events with content type `application/json`. [Repository linking guide](https://answers.netlify.com/t/support-guide-linking-a-repository-via-api/121)
- **Verify.** Visit `/v1/health` on the API, then open the client in a fresh browser. The inbox loads without a session. `GET /v1/priority` reports the saved cards and any pending or failed reviews.
- **API documentation.** The hosted Swagger UI is available at [https://jev-priority-inbox-api.onrender.com/doc/](https://jev-priority-inbox-api.onrender.com/doc/), with its OpenAPI 3.0 document at `/openapi.json`. It documents the implemented `/v1` API, cookie authentication, request and response examples, and status codes.

## Development

Install PostgreSQL server utilities (`pg_config`, `initdb`, `pg_ctl`) and run the tests under a regular OS user. The [test runner](tests/with-postgres.mjs) starts a disposable local PostgreSQL cluster for each suite. It supplies isolated database and provider settings. [PostgreSQL tests](tests/postgres-inbox.test.ts) cover concurrent workers, restart recovery and importing existing SQLite decisions.

```sh
npm run build
npm test
npx playwright install chromium
npm run test:browser
```

The [public reader](src/client/PriorityInbox.tsx), its [styles](src/client/priority-inbox.css), and its [labels](src/locales/priorityInbox.ts) define the page. The [public API](src/server/http/PublicInboxApi.ts) reads the [priority inbox](src/server/application/PublicPriorityInbox.ts). Its [regression tests](tests/public-priority-inbox.test.ts) cover admission, recovery, and isolation from private mail.

The [portal UI](src/client/Portal.tsx) uses [localized copy](src/locales/portal.ts) and a [shared response contract](src/shared/portal.ts). [Navigation tests](tests/portal-navigation.test.ts) cover the [sign-in and role redirects](src/client/PortalNavigation.ts). [PortalApi](src/server/application/PortalApi.ts) uses [PortalAuth](src/server/application/PortalAuth.ts) and [PostgresPortal](src/server/infrastructure/PostgresPortal.ts). [Browser tests](tests/browser/portal.spec.ts) use a [loopback Jev stand-in](tests/browser-jev.ts).

The [browser demo](src/client/ClassifierDemo.tsx) applies the [shared priority policy](src/shared/PriorityPolicy.ts) and [retries receipts](src/client/DemoReceipts.ts). The [relay](src/server/application/BrowserDemoApi.ts) uses the [TypeSafe adapter](src/server/adapters/TypeSafeJev.ts). [Input validation tests](tests/browser/classifier-validation.spec.ts) verify rejected drafts send no classification request. [Integration tests](tests/browser-demo.test.ts) cover delayed writes, usage and replay. [Persistence browser tests](tests/browser/usage-saving.spec.ts) verify result visibility during storage failures and receipt recovery after reload.

The [OpenAPI definition](src/locales/openapi.json) is covered by a [contract test](tests/openapi.test.ts) and a [Swagger UI browser test](tests/browser/swagger.spec.ts). [JSON error tests](tests/json-errors.test.ts) compare the [error handlers](src/server/http/ApiErrors.ts) and [localized messages](src/locales/apiErrors.ts) with the documented responses. See the [API reference](docs/api.md) and [architecture](docs/architecture.md). The optional `npm run compare` command also requires `GEMINI_API_KEY`.
