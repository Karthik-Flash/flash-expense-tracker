# What Flash stores

Plain words for everyone who uses Flash (5C, D-132; updated UpgradePhase 1, D-159). The app
shows the same under Insights > Profile, "What Flash stores", and on the sign-in screen. This
is the basis for the Play Store privacy policy.

- **Bank SMS parsing runs 100% on your phone.** Raw SMS text never leaves your device and is
  never stored on our servers. Never one-time passwords (OTPs), never promotions, never
  anyone's personal messages.
- **Only extracted payment details are synced.** For each parsed bank transaction, the Android
  app uploads only structured fields: amount, timestamp, direction, bank code, account last 4
  digits, channel, payee text, canonical payment reference, and a one-way event hash.
- **Your answers.** Names, categories, labels, one-tap "Paid back" / "Not paid back" replies,
  and who sent you money.
- **Your email**, to sign in. Your password is kept by the sign-in service (Supabase Auth),
  not by Flash.
- **Where.** On servers in Singapore (Supabase), and only you can see your data. The person
  who runs Flash (the admin) sees each account's email, when it joined and last synced, and
  counts (payments, phones): never your payments or messages.
- **Never shared or sold.** Flash does not lend money, score credit or show ads.
- **Instant notifications** are created directly on your phone right after on-device parsing
  (no server wait), using your local merchant name/category cache; one-tap "Paid back" replies
  sync securely in the background using your phone's device token.
- **Delete everything, any time.** In the app: Insights > Profile, Delete my account. It
  deletes every row of your account on the server (including `ingest_events`), then your login,
  then the copy on your phone (D-131). It cannot be undone.

What is kept outside your account: server logs with the method, route, status and time of each
request (never a body, an amount or a name); only when the sign-in service could not be
reached during a deletion, your login's id until a retry deletes it; and the owner's weekly
database backups (the newest 12, on the owner's computer, D-157), which hold every account's
rows until they age out, about three months after a deletion.
