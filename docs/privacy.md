# What Flash stores

Plain words for everyone who uses Flash (5C, D-132; updated UpgradePhase 1 & 2, D-159, D-164).
The app shows the same under Insights > Profile, "What Flash stores", and on the sign-in screen.
This is the basis for the Play Store privacy policy.

- **Payment notification, bank SMS parsing, and receipt OCR run 100% on your phone.** Raw
  notification text, raw SMS text, and raw OCR text never leave your device and are never stored
  on our servers. Never one-time passwords (OTPs), never collect/payment requests, never
  promotions, never personal chats.
- **Bills & warranties (optional).** If you attach a receipt photo or PDF, it is compressed on
  your phone (≤5 MB) and stored in a private bucket under your account (`{owner_id}/...`), viewed
  only via short-lived 5-minute signed URLs, and deleted when you delete the bill or your account.
- **Only extracted payment details are synced.** For each parsed payment notification, bank SMS,
  or manual entry, the Android app uploads only structured fields: amount, timestamp, direction,
  bank/UPI app code, account last 4 digits, channel, payee text, canonical payment reference,
  and a one-way event hash.
- **Your answers.** Names, your own bank accounts/cards (last 4 digits only), categories,
  labels, one-tap "Categorise" / "Paid back" / "Not paid back" / "Ignore" replies, and who sent
  you money.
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
