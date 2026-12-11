# SolPulse Radar Firestore Security Specification

## 1. Data Invariants
- All user data (`paperConfig`, `paperTrades`, `radarCriteria`, `hunterSources`, `caiConfig`, `caiBrain`, `caiCalls`) lives under `/users/{userId}` and MUST match `ownerId == request.auth.uid` with a verified email (`request.auth.token.email_verified == true`).
- `createdAt` and `updatedAt` timestamps MUST equal `request.time` (server timestamps).
- `ownerId` and `createdAt` are immutable after document creation.
- A `PaperTradePosition` or `CaiCallEvent` once settled into a terminal status (`tp_hit`, `sl_hit`, `timeout`, `manual_closed`) CANNOT be mutated back to `open` or edited via `update` (only deleted on explicit user reset).
- Bounded array guard: `matchedReasons` and `riskFlags` on `CaiCallEvent` MUST have `.size() <= 10` and validate element type & `.size() <= 200` on first index when non-empty; `aiBlockedCombos <= 10`, `aiLessons <= 12`, `preTradeRejectLogs <= 15` on `caiBrain`.
- All path variables (`userId`, `configId`, `tradeId`, `criteriaId`, `sourceId`, `brainId`, `callId`) MUST pass `isValidId()`.
- Every string field enforces strict `.size()` bounds; every array/map avoids unbounded growth.

## 2. Dirty Dozen Security Payloads (Must All Return PERMISSION_DENIED)
1. **Unauthenticated read/write**: Read `/users/u1/paperTrades/pt-1` with `auth == null`.
2. **Unverified email spoofing**: Write `/users/u1` with `auth.uid == 'u1'` and `email_verified == false`.
3. **Cross-user access**: Read or write `/users/u2/paperTrades/pt-1` while signed in as `u1`.
4. **Shadow/Ghost field injection**: Create `paperTrades/pt-1` adding an unexpected field `isAdmin: true`.
5. **OwnerId spoofing**: Create `paperTrades/pt-1` under `/users/u1/paperTrades/pt-1` with `ownerId: 'u2'`.
6. **Client timestamp forgery**: Create `paperTrades/pt-1` with `createdAt` set to a forged client timestamp instead of `request.time`.
7. **Immutable field mutation**: Update `paperTrades/pt-1` trying to change `ownerId` or `entryPriceUsd`.
8. **Terminal state resurrection**: Update a closed trade (`status: 'tp_hit'`) back to `status: 'open'`.
9. **Path ID poisoning**: Write to `/users/u1/paperTrades/${'a'.repeat(200)}` or invalid characters `bad/id`.
10. **Value type/range poisoning**: Update `paperConfig/default` with `buyAmountSol: -50` or `takeProfitPct: 999999`.
11. **Unscoped list scraping**: List `/users/u1/paperTrades` as `u2` without `ownerId == request.auth.uid`.
12. **PII cross-user leak**: `get` `/users/u1` (contains `email`) while signed in as `u2`.
