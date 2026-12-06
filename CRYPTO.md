# Cryptography

The native `aparte/1` format now calls PQBox for AES-GCM, HKDF, HMAC, SHA-256,
constant-time comparisons and the production Argon2id KDF. The AES-GCM nonce
and tag layout is a compatibility exception: existing vaults and Rust/browser
interoperability require exactly these bytes. The browser's vault keys are
non-extractable WebCrypto keys; their operations remain within the browser
cryptographic API rather than exporting these keys. Known-answer fixtures
cover the established format. Argon2 RFC test vectors outside the vault's
format keep the optional test-only implementation.

New inbox items use versioned APX2 PQBox-max sealed boxes (ML-KEM-1024 and P-384).
The data is bound to the vault and recipient context. On unlock, a legacy inbox
key is migrated atomically into a new key file while retaining the wrapped old
key so queued APX1 shares remain readable. The service worker writes only APX2;
no new classical-only X25519 item is produced by it. Existing vault key
wrapping remains AES-GCM for compatibility with non-extractable browser keys.
Concurrent unlocks retain the winning persisted key. Unknown key file versions
are refused, not reset. API transport protocols remain unchanged.

Follow https://github.com/maxgfr/pqbox/blob/main/docs/INTEGRATION.md
