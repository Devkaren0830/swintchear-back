# Graph Report - Switchear Back  (2026-12-04)

## Corpus Check
- 41 files · ~40,620 words
- Verdict: corpus is large enough that graph structure adds value.
- Unclassified: 3 file(s) not represented in the graph (top: (none) 2, .example 1)

## Summary
- 355 nodes · 734 edges · 26 communities (13 shown, 13 thin omitted)
- Extraction: 98% EXTRACTED · 2% INFERRED · 0% AMBIGUOUS · INFERRED: 14 edges (avg confidence: 0.85)
- Token cost: 0 input · 0 output

## Graph Freshness
- Built from commit: `784f05d5`
- Run `git rev-parse HEAD` and compare to check if the graph is stale.
- Run `graphify update .` after code changes (no API cost).

## Community Hubs (Navigation)
- userWhatsAppManager.js
- whatsapp.js
- whatsappService.js
- router.js
- vitest
- AudioTranscriptionService
- index.js
- whatsappSync.js
- dependencies
- package.json
- deploy
- scripts
- devDependencies
- cloudinary
- cors
- express
- express-rate-limit
- ffmpeg-static
- jsonwebtoken
- libphonenumber-js
- mysql2
- pino
- qrcode
- router@^2.2.0
- wavefile
- @whiskeysockets/baileys

## God Nodes (most connected - your core abstractions)
1. `WhatsAppService` - 18 edges
2. `vitest` - 16 edges
3. `AudioTranscriptionService` - 15 edges
4. `start()` - 15 edges
5. `processMessages()` - 15 edges
6. `useMySQLAuthState()` - 14 edges
7. `initWhatsApp()` - 13 edges
8. `Utils_DB` - 13 edges
9. `sendUserWhatsAppMessage()` - 11 edges
10. `pool` - 10 edges

## Surprising Connections (you probably didn't know these)
- `registerSocketEvents()` --calls--> `decodeToken()`  [EXTRACTED]
  services/socket/socketEvents.js → services/libs/jwt.js
- `notifyAdminsOfSupportMessage()` --calls--> `sendAdminSupportNotification()`  [EXTRACTED]
  services/router/router.js → services/libs/pushNotifications.js
- `processMessages()` --calls--> `sendPushNotification()`  [EXTRACTED]
  services/libs/userWhatsAppManager.js → services/libs/pushNotifications.js
- `checkPersonalUserToken()` --calls--> `normalizePhoneNumber()`  [EXTRACTED]
  services/router/router.js → services/libs/userWhatsAppManager.js
- `rejectMismatchedPhone()` --calls--> `useMySQLAuthState()`  [EXTRACTED]
  services/libs/userWhatsAppManager.js → services/libs/whatsappAuthState.js

## Import Cycles
- None detected.

## Communities (26 total, 13 thin omitted)

### Community 0 - "userWhatsAppManager.js"
Cohesion: 0.09
Nodes (44): getDefaultNotificationSchedule(), isValidTimeZone(), isWithinNotificationSchedule(), WEEKDAYS, WORKSPACE_DEFAULTS, convertAudioToWhatsAppFormat(), disconnectHistory, downloadRemoteMedia() (+36 more)

### Community 1 - "whatsapp.js"
Cohesion: 0.07
Nodes (38): checkNewNumberLimit(), credsSaving, extractPhoneFromJid(), forceCentralConnect(), getCurrentUserPhone(), getLogger(), getPairingCode(), getQR() (+30 more)

### Community 2 - "whatsappService.js"
Cohesion: 0.07
Nodes (20): generateOTP(), sendOTPByTelegram(), sendOTPByWhatsApp(), sendRateLimited(), WhatsAppService, dbReady, tables(), generateToken() (+12 more)

### Community 3 - "router.js"
Cohesion: 0.09
Nodes (31): pool, checkAdminToken(), checkToken(), decodeToken(), generateAdminToken(), accessTokenCache, deleteAdminPushToken(), deletePushToken() (+23 more)

### Community 4 - "vitest"
Cohesion: 0.07
Nodes (16): vitest, createAuthRateLimitHandler(), cleanPhone(), isValidFormat(), connectedSocket(), createIo(), createSocket(), decodeTokenMock (+8 more)

### Community 5 - "AudioTranscriptionService"
Cohesion: 0.11
Nodes (9): AudioTranscriptionService, execPromise, isAllowedAudioUrl(), OPENAI_RETRY_MS, WHISPER_WORKER_URL, chain, getTranscriber(), loadTranscriber() (+1 more)

### Community 6 - "index.js"
Cohesion: 0.11
Nodes (16): app, generalLimiter, io, ORIGINS, server, dotenv@^17.4.2, dotenv, createTransporter() (+8 more)

### Community 7 - "whatsappSync.js"
Cohesion: 0.35
Nodes (10): extractPhoneFromJid(), getContactNameFromWhatsApp(), markMessagesAsRead(), markMessagesAsReadFromSwitchear(), normalizeWhatsAppTimestamp(), processIncomingWhatsAppMessage(), resolveMessageDirection(), saveWhatsAppContact() (+2 more)

### Community 8 - "dependencies"
Cohesion: 0.18
Nodes (11): dependencies, bcrypt@^6.0.0, nodemailer@^9.0.4, qrcode-terminal@^0.12.0, socket.io@^4.8.3, @xenova/transformers@^2.17.2, bcrypt, nodemailer (+3 more)

### Community 9 - "package.json"
Cohesion: 0.22
Nodes (8): author, description, keywords, license, main, name, type, version

### Community 10 - "deploy"
Cohesion: 0.25
Nodes (7): deploy, dockerfilePath, healthcheckPath, healthcheckTimeout, restartPolicyMaxRetries, restartPolicyType, $schema

### Community 11 - "scripts"
Cohesion: 0.40
Nodes (5): scripts, dev, start, test, test:watch

### Community 12 - "devDependencies"
Cohesion: 0.50
Nodes (4): devDependencies, nodemon@^3.1.14, vitest@^4.1.11, nodemon

## Knowledge Gaps
- **13 thin communities (<3 nodes) omitted from report** — run `graphify query` to explore isolated nodes.

## Suggested Questions
_Questions this graph is uniquely positioned to answer:_

- **Why does `vitest` connect `vitest` to `userWhatsAppManager.js`, `whatsapp.js`, `whatsappService.js`, `router.js`, `AudioTranscriptionService`, `index.js`, `package.json`, `devDependencies`?**
  _High betweenness centrality (0.108) - this node is a cross-community bridge._
- **Should `userWhatsAppManager.js` be split into smaller, more focused modules?**
  _Cohesion score 0.08874912648497554 - nodes in this community are weakly interconnected._
- **Why does `WhatsAppService` connect `whatsappService.js` to `userWhatsAppManager.js`, `router.js`?**
  _High betweenness centrality (0.076) - this node is a cross-community bridge._
- **Should `whatsapp.js` be split into smaller, more focused modules?**
  _Cohesion score 0.07142857142857142 - nodes in this community are weakly interconnected._
- **Should `whatsappService.js` be split into smaller, more focused modules?**
  _Cohesion score 0.07482993197278912 - nodes in this community are weakly interconnected._
- **Should `router.js` be split into smaller, more focused modules?**
  _Cohesion score 0.08846153846153847 - nodes in this community are weakly interconnected._
- **Should `vitest` be split into smaller, more focused modules?**
  _Cohesion score 0.07386363636363637 - nodes in this community are weakly interconnected._