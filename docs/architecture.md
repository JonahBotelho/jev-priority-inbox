# Public demo architecture

```mermaid
flowchart LR
  Resend[Resend receiving] -->|signed delivery| API[Public Render API]
  API -->|unique email ID| DB[(Neon PostgreSQL)]
  DB -->|pending job| Worker[Render classification worker]
  Worker -->|retrieve received email| Resend
  Samples[Fictional sample provider] -->|sample mode| Worker
  Worker -->|subject, text, arrival, role, time zone| Fn[Authenticated Netlify Function]
  Fn --> Gateway[Netlify AI Gateway]
  Gateway --> Jev[Jev 1.14.0]
  Jev -->|urgency probabilities| Gateway
  Gateway --> Fn
  Fn --> Worker
  Worker -->|validated decision| DB
  MiniPC[Mini PC running local Qwen] -->|claim cleaned email and submit summary over HTTPS| API
  API -->|lease job or store summary and erase queued text| DB
  Browser[Render static client] -->|GET /v1/priority| API
  Browser -->|credentialed portal requests| Auth[Account and role checks inside Render API]
  Auth -->|accounts and revocable sessions| DB
  Auth -->|signed-in classification| Fn
  Browser -->|typed demo email| Relay[Authenticated demo relay on Render]
  Relay -->|verify session| DB
  Relay -->|native API key| TypeSafe[TypeSafe System One]
  TypeSafe -->|Jev probabilities| Relay
  Relay -->|signed result| Browser
  Browser -->|apply priority policy and show result| Browser
  Browser -->|acknowledge signed receipt| Relay
  Relay -->|retry receipt and usage after response| DB
  Auth -->|personal usage and results| DB
  Auth -->|administrator-only directory| DB
  API -->|read current mailbox| DB
  API -->|priority cards and review status| Browser
```

In sample mode the mailbox namespace includes a digest of the pinned model, rubric, recipient context and fictional inputs. In receiving mode the worker uses a separate namespace for the real address. A verified webhook wakes the worker. It fetches the original by Resend email ID and checks the delivery envelope again. The worker cleans links, email addresses, quoted history, and signatures from model inputs and public mail text. Routine real mail retains its cleaned subject, arrival time and any completed summary. With summaries enabled, the cleaned body is queued until completion or expiry. The public API never returns the queued input.

The priority policy admits an email when Emergency plus Urgent probability is at least 0.80. An admitted email is Emergency at an Emergency probability of at least 0.75. Other admitted emails are Urgent. The public read path uses the model's stored tier and excludes records without probabilities.

The database enforces uniqueness on the mailbox and provider ID. Workers claim rows atomically with `FOR UPDATE SKIP LOCKED`. A worker that crashes leaves a one-minute lease. After it expires, another worker can claim the job. Only the current claim can commit a result. A committed decision survives a redeploy. An interrupted external inference can be repeated if its result never reached PostgreSQL.

The browser reads one public inbox. The Render API keeps the Neon connection string and both providers' credentials on the server.

The account portal uses the same Render API process and Neon database. Its tables hold scrypt password hashes, user roles, sessions and per-user classification receipts. Public inbox reads and Resend deliveries are separate from personal API usage. The static client, Render API, Neon and Netlify inference function are independently hosted.

The relay verifies the session, calls TypeSafe and returns a signed result immediately. The browser renders the decision, retains the receipt in local storage and acknowledges it in the background. Both server and browser retry failed persistence. PostgreSQL inserts the result ID and increments personal usage in one transaction. A duplicate receipt preserves the original history and count. Acknowledgements are free, and their response headers refresh the displayed usage.

The server retry queue is held in memory. After a restart, the browser's saved receipt restores an unconfirmed result when the account reconnects. Clearing browser storage before acknowledgement removes that recovery copy. Receipts contain result metadata and an account ID, and omit the submitted email text.
