# Jameya Seat Reservation Service

Backend for reserving seats in a Jameya (a collaborative savings group). A
Jameya with a duration of N months has N seats; each seat has its own joining
fee, and seat number n is assumed to be the member who receives the payout in
month n.

A user places a temporary hold on a seat, pays the joining fee, and the seat is
confirmed when the payment succeeds. The central business rule is:

> A user is charged only if the seat can be confirmed. "Charge, then refund
> because the seat was gone" is not a normal path.

Stack: Node.js 20+, TypeScript (strict), NestJS, PostgreSQL through the `pg`
driver with plain SQL (no ORM, so every lock and guard is visible), Jest.

## Running locally

Requirements: Node.js 20 or later, Docker (for PostgreSQL).

```bash
npm install
cp .env.example .env            # defaults match docker-compose.yml
docker compose up -d            # PostgreSQL 16 on localhost:5432
export $(grep -v '^#' .env | xargs)
npm run migrate                 # applies migrations/*.sql
npm run seed                    # one Jameya with 12 seats and five users
npm run build && npm start      # or: npm run start:dev
```

The seed prints the Jameya id and the user ids. Example session:

```bash
JAMEYA=11111111-1111-4111-8111-111111111111
USER=22222222-2222-4222-8222-000000000001          # verified, low risk

curl -s localhost:3000/api/v1/jameyas/$JAMEYA/seats
curl -s -X POST localhost:3000/api/v1/seats/<seatId>/reservations \
     -H "x-user-id: $USER" -H "Idempotency-Key: $(uuidgen)"
curl -s -X POST localhost:3000/api/v1/reservations/<reservationId>/payments \
     -H "x-user-id: $USER"
```

To simulate the provider callback, sign the body with `WEBHOOK_SECRET`:

```bash
BODY='{"eventId":"evt_1","providerPaymentId":"<pay_...>","status":"paid"}'
SIG=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac dev-secret | awk '{print $2}')
curl -s -X POST localhost:3000/api/v1/webhooks/payments \
     -H 'content-type: application/json' -H "x-signature: $SIG" -d "$BODY"
```

The `providerPaymentId` is in `payments.provider_payment_id`. Within about one
second the outbox dispatcher delivers the result and the reservation becomes
`confirmed`.

## Tests

```bash
npm test
```

No setup is needed. If `DATABASE_URL` is not set, the Jest global setup
(`test/setup/global-setup.mjs`) starts a throwaway PostgreSQL with the
`embedded-postgres` package on a free port, and the global teardown stops it and
deletes its files. PostgreSQL refuses to run as root; when the tests run as
root (for example in a container) the server is started as a separate
`postgres` OS user, which is created if it does not exist.

If `DATABASE_URL` is set, the tests use that database instead. Point it at a
disposable database: the tests truncate every table.

The tests boot the real application (controllers, services, SQL) against a real
PostgreSQL and call it over HTTP. Only the two external services are replaced:
the KYC client and the payment gateway. The database is never mocked, because
row locks, `NOWAIT`, `SKIP LOCKED` and partial unique indexes are what is being
tested. Background workers are not started on timers in tests; each test calls
`runOnce()` on the worker it needs, and moves time by setting `expires_at` or
`created_at` in the past.

| Test | File |
|---|---|
| T01 100 users, same seat, concurrently | `test/reservation-concurrency.spec.ts` |
| T02 1000 users, random seats of one 12-seat Jameya | `test/reservation-concurrency.spec.ts` |
| T03 Idempotency key, sequential and concurrent | `test/reservation-rules.spec.ts` |
| T04 Second hold for the same user | `test/reservation-rules.spec.ts` |
| T05 Eligibility, KYC down with fresh / stale cache | `test/reservation-rules.spec.ts` |
| T06 Happy path | `test/payment-flow.spec.ts` |
| T07 Duplicate paid webhook (sequential and concurrent) | `test/payment-flow.spec.ts` |
| T08 Payment failed | `test/payment-flow.spec.ts` |
| T09 Hold expires with no payment | `test/expiry-and-late-payments.spec.ts` |
| T10 Hold expires while payment pending at provider | `test/expiry-and-late-payments.spec.ts` |
| T11 Payment on an expired or nearly expired hold | `test/payment-flow.spec.ts` |
| T12 Late success, seat still available | `test/expiry-and-late-payments.spec.ts` |
| T13 Late success, seat taken by someone else | `test/expiry-and-late-payments.spec.ts` |
| T14 Webhook with a bad signature | `test/payment-flow.spec.ts` |
| T15 Missing webhook, polling worker | `test/payment-flow.spec.ts` |
| T16 Cancel | `test/reservation-rules.spec.ts` |

T02 issues all 1000 requests at once over 100 keep-alive connections. Opening
1000 new connections in the same instant would overflow the operating system's
listen backlog on a single machine (128 on macOS) before the requests reach the
service.

Other scripts: `npm run build`, `npm run lint`, `npm run format`.

## API

Prefix `/api/v1`. Authenticated endpoints read the user id from the `x-user-id`
header (see "Authentication" below). Errors always have the shape
`{ "error": { "code": "...", "message": "..." } }`.

| Method and path | Purpose | Success | Errors |
|---|---|---|---|
| `GET /jameyas/:jameyaId/seats` | Seat map: number, payout month, fee, status | 200 | 404 `JAMEYA_NOT_FOUND` |
| `POST /seats/:seatId/reservations` | Hold a seat. Requires `Idempotency-Key` | 201 new hold, 200 replay | 409 `SEAT_TAKEN`, 409 `USER_HAS_ACTIVE_HOLD`, 403 `NOT_ELIGIBLE`, 503 `KYC_UNAVAILABLE`, 400 `IDEMPOTENCY_KEY_REQUIRED`, 422 `IDEMPOTENCY_KEY_REUSED`, 404 `SEAT_NOT_FOUND` |
| `GET /reservations/:id` | Reservation and its latest payment (owner only) | 200 | 404 `RESERVATION_NOT_FOUND` |
| `DELETE /reservations/:id` | Release an unpaid hold (owner only) | 200 | 409 `PAYMENT_IN_PROGRESS`, 409 `NOT_ACTIVE`, 404 `RESERVATION_NOT_FOUND` |
| `POST /reservations/:id/payments` | Start payment for an active hold (owner only) | 201 new, 200 existing pending payment | 409 `NOT_ACTIVE`, 409 `HOLD_EXPIRING`, 403 `NOT_ELIGIBLE`, 503 `KYC_UNAVAILABLE`, 503 `PAYMENT_PROVIDER_UNAVAILABLE`, 404 `RESERVATION_NOT_FOUND` |
| `POST /webhooks/payments` | Provider callback, HMAC-SHA256 in `x-signature` | 200 `{ outcome }` | 401 `INVALID_SIGNATURE`, 400 `VALIDATION_FAILED` |

All authenticated endpoints also return 401 `UNAUTHENTICATED` for a missing or
malformed `x-user-id`, or an unknown user. Reservations and payments of other
users answer 404, so ids cannot be probed.

`expiresAt` is always set by the server from the database clock. Clients only
display a countdown.

## How the guarantees are enforced

| Requirement | Mechanism | Where |
|---|---|---|
| No double booking | The reserve transaction locks the seat row with `SELECT ... FOR UPDATE NOWAIT`, checks `status = 'available'`, inserts the reservation and sets the seat `on_hold`. A busy lock (SQLSTATE 55P03) is answered with `SEAT_TAKEN` at once instead of queueing. Backstop: the partial unique index `reservations_one_live_per_seat` on `(seat_id) WHERE status IN ('active','confirmed')`. | `src/reservations/reservations.service.ts` (`holdSeatInTransaction`), `src/seats/seats.repository.ts` (`lockNoWait`), `migrations/001_initial_schema.sql` |
| One hold per user | Partial unique index `reservations_one_active_per_user` on `(user_id) WHERE status = 'active'`, mapped to `USER_HAS_ACTIVE_HOLD`. | `migrations/001_initial_schema.sql`, `src/reservations/reservations.service.ts` (`mapReserveError`) |
| No charge-then-refund as a normal path | (1) The payment session always ends before the hold: `payment.expires_at = min(now + PAYMENT_TIMEOUT, hold.expires_at - PAYMENT_SAFETY_MARGIN)`, and a payment is refused (`HOLD_EXPIRING`) if less than `MIN_PAYMENT_WINDOW` would remain. (2) The expiry worker never releases a seat while the provider still reports the payment as pending; it releases only on a final status from the provider. (3) Cancel is refused while a payment is pending or paid. (4) Live KYC check before the payment is created, so an ineligible user is never sent to checkout. | `src/payments/payment-expiry.ts`, `src/reservations/reservation-payments.service.ts`, `src/reservations/reservation-expiry.worker.ts`, `src/reservations/reservations.service.ts` (`cancel`) |
| Refund only as an exception | The single refund path: a successful payment for a reservation that is no longer active, whose seat cannot be re-acquired. The payment goes `paid -> refund_required` in the same transaction as the decision, the provider refund is called after commit, then `refund_required -> refunded`. An `ALERT` log is emitted. A failed refund call stays `refund_required` and the reconciliation job retries it. | `src/reservations/paid-payment.handler.ts`, `src/payments/refund.service.ts`, `src/reservations/reconciliation.job.ts` |
| Payment success | Webhook, polling worker and expiry worker all call one function that applies a provider status with a guarded `UPDATE payments ... WHERE status = 'pending'` and writes the outbox event in the same transaction. The consumer confirms the reservation and marks the seat `taken`. | `src/payments/payment-status.service.ts` (`applyProviderStatus`), `src/reservations/payment-events.consumer.ts`, `src/reservations/paid-payment.handler.ts` |
| Payment failure | Same path with `payment.failed` / `payment.expired`: an active reservation becomes `failed` and the seat `available`. | `src/reservations/payment-events.consumer.ts` (`onFailed`) |
| Temporary reservations | Holds carry `expires_at = now() + HOLD_DURATION_SECONDS` (database clock). The expiry worker selects due holds with `FOR UPDATE SKIP LOCKED` so several instances can run it without blocking each other. | `src/reservations/reservations.repository.ts` (`insertActive`), `src/reservations/reservation-expiry.worker.ts` |
| Race conditions | Every state change is a guarded `UPDATE ... WHERE id = $1 AND status = ANY($from)`; whichever actor arrives second changes zero rows and stops. Start-payment, cancel and the paid handler lock the reservation row, so they serialise. No network call is made while a transaction is open (KYC before, provider calls after). A double tap with the same idempotency key is serialised by a per-user-and-key advisory lock. | `src/seats/seats.repository.ts`, `src/reservations/reservations.repository.ts`, `src/database/database.service.ts`, `src/reservations/reservations.service.ts` |
| Duplicate callbacks | Webhooks lock the payment row, log every signed callback in `payment_webhook_events` with outcome `applied`, `duplicate` or `ignored`, and apply a status only to a pending payment. Outbox delivery is at-least-once; the consumer records each event id in `processed_events` in the same transaction as its effects, so a redelivered event changes nothing. | `src/payments/webhooks.service.ts`, `src/outbox/outbox-dispatcher.ts`, `src/reservations/processed-events.ts` |
| Idempotent reserve | `Idempotency-Key` is required. A replay by the same user returns the original reservation with 200. Unique constraint `(user_id, idempotency_key)` is the backstop. | `src/reservations/reservations.service.ts`, `src/reservations/idempotency-key.ts` |
| KYC slow or down | 300 ms timeout. At reserve time a cached answer younger than 5 minutes is used without calling KYC. If KYC fails, a cached answer younger than 24 hours is accepted; otherwise `KYC_UNAVAILABLE`. Payment always calls KYC live, with the same 24-hour fallback. | `src/kyc/eligibility.service.ts` |
| Audit | Every change of a seat, reservation or payment writes an `audit_log` row with the same transaction client. | `src/audit/audit.service.ts`, callers in the repositories and services above |
| Stale availability is acceptable | An in-memory seats-left counter per Jameya (refreshed every 5 seconds, adjusted on hold and release) turns requests away for a sold-out Jameya before any transaction. It is only a hint; the database decides. | `src/seats/seats-left.cache.ts` |

### State machines

```
Seat:        available -> on_hold -> taken
             on_hold -> available                          (hold released)

Reservation: active -> confirmed | expired | cancelled | failed
             expired | failed -> confirmed                 (late successful payment, seat still free)

Payment:     pending -> paid | failed | expired
             failed | expired -> paid                      (provider reports success late)
             paid -> refund_required -> refunded           (exception path only)
```

## Module layout

| Module | Responsibility |
|---|---|
| `src/seats` | Seat map, seat state transitions, seats-left pre-check |
| `src/reservations` | Reserve, cancel, start payment, consumer of payment events, expiry worker, reconciliation job |
| `src/payments` | Payment records, provider gateway interface and mock, webhook, status application, refunds, polling worker. Never reads or writes reservation or seat tables. |
| `src/outbox` | Outbox writer and in-process dispatcher |
| `src/kyc` | KYC client interface and mock, eligibility rules and caching |
| `src/audit` | Audit log writer |
| `src/database` | `DatabaseService` (`query`, `withTransaction`), migration runner, seed |
| `src/common` | Error codes, domain error, exception filter, auth stub |
| `src/workers` | Interval scheduler for the four background workers |

## Configuration

All settings are environment variables; see `.env.example`. Defaults:

| Name | Default | Meaning |
|---|---|---|
| `HOLD_DURATION_SECONDS` | 600 | A seat hold lasts 10 minutes |
| `PAYMENT_TIMEOUT_SECONDS` | 480 | A payment session lasts at most 8 minutes |
| `PAYMENT_SAFETY_MARGIN_SECONDS` | 60 | A payment session ends at least this long before the hold |
| `MIN_PAYMENT_WINDOW_SECONDS` | 120 | A payment is not started if less than this would remain |
| `KYC_RESERVE_CACHE_MAX_AGE_SECONDS` | 300 | Cached eligibility accepted at reserve time |
| `KYC_FALLBACK_MAX_AGE_SECONDS` | 86400 | Cached eligibility accepted when KYC is down |
| `KYC_TIMEOUT_MS` | 300 | Timeout for a KYC call |
| `EXPIRY_WORKER_INTERVAL_MS` | 5000 | |
| `PAYMENT_POLL_INTERVAL_MS` | 15000 | |
| `OUTBOX_DISPATCH_INTERVAL_MS` | 1000 | |
| `RECONCILIATION_INTERVAL_MS` | 60000 | |
| `WEBHOOK_SECRET` | dev-secret | HMAC secret for webhook signatures |
| `DATABASE_URL` | | PostgreSQL connection string |
| `DATABASE_POOL_MAX` | 20 | Connection pool size per instance |
| `PORT` | 3000 | HTTP port |
| `WORKERS_ENABLED` | true | Run the background workers on their intervals |

Fixed constants in code: the polling worker leaves a pending payment alone for
its first 30 seconds (`POLL_MIN_AGE_SECONDS`, its webhook is probably on the
way), and the reconciliation job ignores paid payments changed in the last 60
seconds (`RECONCILIATION_GRACE_SECONDS`, their outbox event is probably being
delivered).

## Authentication

`src/common/auth/user-id.guard.ts` is a stub: it reads the user id from the
`x-user-id` header. It stands in for the identity taken from a verified login
token. The user id is never accepted from the request body.

## Differences from production

This repository is one deployable NestJS application. In the production design:

- The Payment Middleware is a separate service with its own database. Here it is
  the `payments` module, which keeps the same boundary: it writes only
  payments, webhook events, outbox and audit rows.
- Payment results travel through RabbitMQ. Here the `OutboxDispatcher` delivers
  outbox rows to the in-process consumer; in production it publishes them to
  RabbitMQ instead. The outbox table, the at-least-once semantics and the
  idempotent consumer are the same.
- The seats-left counter lives in memory per instance. Production keeps it in
  Redis so all instances share it.
- The KYC client and the payment gateway are in-memory mocks
  (`src/kyc/mock-kyc-client.ts`, `src/payments/gateway/mock-payment-gateway.ts`).
  A real provider must enforce the session expiry we send it and treat our
  idempotency key as the merchant reference.
- Authentication is a header stub instead of verified tokens.

## Out of scope for the code

Designed but not implemented here:

- The waitlist for released seats
- Per-user rate limiting
- The marketplace listing and ranking
- RabbitMQ
- A real payment provider
- Real authentication
