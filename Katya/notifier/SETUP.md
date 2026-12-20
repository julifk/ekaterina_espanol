# Daily 7:00 activity summary: setup

Every morning at 07:00 (Madrid time) you get an email about the previous day: when the student connected, how long they were actually active, which pages and sections they used, and every exercise they got wrong (what they answered and what was correct).

Course pages cannot send email by themselves, so this needs a small free service. It uses Cloudflare Workers (free plan) for the schedule and storage, and sends the email through your existing form-submit service (or through Resend if you prefer). Setup takes about 15 minutes and is done once.

A form service alone cannot send at a fixed time, which is why the worker is needed: it collects the activity and, at 07:00, posts one summary to your form, and the form emails it to you.

## What you have

| File | Where it goes |
| --- | --- |
| `index.html`, `repaso-14-octubre-2026.html`, `tracker.js` | Next to your other course files |
| `worker.js`, `wrangler.toml`, `schema.sql` | Only on your computer, used once to deploy |

## 1. Deploy the worker

You need Node.js installed. In a terminal, inside this `notifier` folder:

```
npx wrangler login
npx wrangler d1 create curso-actividad
```

Copy the `database_id` it prints into `wrangler.toml`. Then:

```
npx wrangler d1 execute curso-actividad --remote --file=schema.sql
```

## 2. Choose how the email is sent

### Option A: your form-submit service (recommended, nothing new to sign up for)

1. In `wrangler.toml`, paste the address your form posts to into `FORM_ENDPOINT`.
2. Store one secret (the command asks you to paste the value). Use any long password you invent; it protects the test command in step 4:

```
npx wrangler secret put ADMIN_KEY
```

3. If your service gave you an access key, also run `npx wrangler secret put FORM_ACCESS_KEY`.

The form service sends the email to `uulia@hotmail.com`, so no address is stored in the worker. Some services email you a confirmation link the first time something is submitted. Click it, or the summaries will not arrive.

Some free form plans reject submissions that do not come from a web page. If step 4 shows an error from the form service, set `FORM_ORIGIN` in `wrangler.toml` to the address of your course site. If it still fails, ask the service about server-side or API submissions, or use Option B.

### Option B: Resend

1. Create a free account at resend.com **using the address that should receive the summaries**. With the test sender `onboarding@resend.dev`, Resend only delivers to the address of your own account.
2. Create an API key in Resend.
3. Store the three secrets (each command asks you to paste the value):

```
npx wrangler secret put RESEND_API_KEY
npx wrangler secret put TO_EMAIL
npx wrangler secret put ADMIN_KEY
```

When the command asks for `TO_EMAIL`, enter `uulia@hotmail.com`. `ADMIN_KEY` is any long password you invent; it protects the test command in step 4.

For more reliable delivery to Hotmail/Outlook, verify your own domain in Resend and set `FROM_EMAIL` in `wrangler.toml`. Until then, check the spam folder the first time.

## 3. Deploy and connect the pages

```
npx wrangler deploy
```

It prints an address like `https://curso-actividad.your-name.workers.dev`. Open `tracker.js` and replace the `ENDPOINT` line near the top:

```
var ENDPOINT = 'https://curso-actividad.your-name.workers.dev/event';
```

Then in `wrangler.toml` set `ALLOWED_ORIGIN` to the address of the site where the course is published, and run `npx wrangler deploy` again.

Upload `tracker.js`, `index.html` and `repaso-14-octubre-2026.html` with your other files.

**Older pages** (`repaso-30-septiembre-2026.html`, `repaso-unidad-4-trabajo.html`, ...): add this line right before `</body>` in each one:

```
<script src="tracker.js"></script>
```

That is enough to record visits, active time and links clicked. Exercise errors are recorded only on pages that report them. The new repaso does this already. On other pages, call `Tracker.answer({ id, section, ok, given, expected, prompt })` wherever an answer is checked.

## 4. Test it

Open the course in a browser (tracking starts by itself and the privacy notice appears once) and do an exercise wrong on purpose. Then send yourself the summary right now:

```
curl -X POST "https://curso-actividad.your-name.workers.dev/send-test" -H "x-admin-key: YOUR_ADMIN_KEY"
```

Use `?day=YYYY-MM-DD` at the end of the address to choose a different day. The test counts today's activity only if you pass today's date, because the normal summary is for the previous day.

## How it behaves

- One summary per day goes out at 07:00 Madrid time all year, summer and winter time included. The worker checks every 10 minutes from 07:00. If the email fails (for example the form service is down), it retries every 10 minutes until 09:59 and sends as soon as it works. It never sends the same day twice.
- If there was no activity the previous day, you get a short "sin actividad" email.
- Events older than 90 days are deleted.
- Active time counts only while the page is visible and the student has used it in the last minute.

## Privacy

Tracking is automatic: it starts on the student's first visit, with no button to press. On that first visit the student sees a bilingual (Spanish and Russian) notice, once, explaining what is recorded and who receives it. The footer link **Privacidad** on the index and lesson pages opens a panel where they can read this again, type a name, or switch tracking off.

Stored: an anonymous random id, the optional first name they type, pages, times, section names, link text, exercise answers marked right or wrong, and JavaScript error messages. Not stored: free-text writing (the "Escribe" box), IP addresses, or anything typed outside exercises.

Because you are in the EU, keep the notice and the **Privacidad** link, and tell the student that you receive this summary. Recording someone's activity without telling them is not something to do, and the rules on tracking people's use of a website expect that they are informed and can object. If you add another course page, use the same `tracker.js` so the notice and the choice carry over.

## Limits

- The student's progress and identity live in their browser. A different device or a cleared browser counts as a new student id, so it appears as a separate person in the email unless they type the same name.
- Anyone who knows the worker address could send fake events. `ALLOWED_ORIGIN` blocks other websites, but not someone sending requests by hand. Treat the numbers as a teaching aid, not as proof.
