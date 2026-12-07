# SETUP (සිංහල) — AnantPlay සිංහල / දෙමළ උපසිරැසි පාලම v5.1

**මුළු සැකසුමම එක් URL එකක් — එක් වරක් paste කිරීමක් පමණයි.** AnantPlay එක කැපගසා (fork) නොවී,
වෙනස් නොකර, නිල එළිදැක්වීමේ පරිදිම (v2.27.1+) භාවිතා කෙරේ — Android දුරකථන, Android TV, Fire TV,
Windows සහ Mac සියල්ලටම එකම URL එක.

---

## ආකාරය A — Cloudflare Worker (නිර්දේශිතයි, නොමිලේ, මිනිත්තු 2ක දෙයක්)

### 1 · අවශ්‍ය දේ
- නොමිලේ Cloudflare ගිණුමක් (`*.workers.dev` උප-වසම නොමිලේ).
- Node 20+ (wrangler 4 සඳහා). ගෝලීය install අවශ්‍ය නැහැ — wrangler මේ repo එකේ pinned
  devDependency එකකි.

### 2 · Worker එක deploy කරන්න
```bash
cd anantplay-si-subs-bridge
npm ci                 # pinned wrangler එක install වේ (dev පමණි)
npx wrangler login   # headless/CI: export CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID instead (no browser)

# KV (දැන්ම කරන්න — ස්ථිර උපසිරැසි කෑෂ් + රැකෙන රැකියා store), සදාකාලිකව නොමිලේ:
npx wrangler kv namespace create SUBS_KV   # id එකක් print වේ → wrangler.toml එකට paste කරන්න

# provider එකකට නීතික යතුරු 1 බැගින් (සකසා නැති provider ස්වයංක්‍රීයවම මඟහැරේ):
npx wrangler secret put AZURE_TRANSLATOR_KEY    # Azure AI Translator F0: මාසික අකුරු මිලියන 2 නොමිලේ (ප්‍රධාන එන්ජිම)
npx wrangler secret put AZURE_TRANSLATOR_REGION # අවශ්‍ය නම් පමණි (default: global)
npx wrangler secret put GOOGLE_V3_KEY           # Google Cloud Translation: මාසික අකුරු 500,000 නොමිලේ
npx wrangler secret put GEMINI_API_KEY           # Gemini නොමිලේ මට්ටම (චිත්‍රපටි-පොලිෂ් LLM)

# මිනිස් උපසිරැසි යතුරු (අවශ්‍ය නම් පමණි — පාලම ඒ නැතිවත් වැඩ කරයි):
npx wrangler secret put SUBDL_API_KEY
npx wrangler secret put SUBSOURCE_API_KEY

# Whisper (ශ්‍රව්‍යතා චිත්‍රාගාරය) — නැත්නම් එක් ඉල්ලීමකට X-Groq-Key header එකක් යවන්න:
npx wrangler secret put GROQ_API_KEY

npx wrangler deploy
```

Workers-AI Whisper (බාහිර යතුරක් නැති): `wrangler.toml` එකේ `[ai]` block එක uncomment කර නැවත
deploy කරන්න. KV නැතිවත් worker crash වන්නේ නැහැ — `/health` එකේ `status: "degraded"` +
`storageWarn` එකෙන් නිවැරදි fix එකම කියවේ.

### 3 · එක් URL එක AnantPlay එකට paste කරන්න (v2.27.1+)
1. `https://<your-worker>/` dashboard එක විවෘත කරන්න — **Tab 1** එකේ එක් tap එකක **Copy** බොත්තම තියෙනවා.
2. AnantPlay → **Settings → Player → Subtitle addon** → `https://<your-worker>/manifest.json`
   paste කරන්න → OK. (AnantPlay එකම `/manifest.json` අනුලකුණ ඉවත් කරගනී — full URL එක paste
   කිරීම තමයි නිවැරදි ක්‍රමය.)
3. **Settings → Subtitles** → **Auto subtitles** → **Sinhala (සිංහල)** හෝ **Tamil (தமிழ்)** තෝරන්න.
4. ඕනෑම චිත්‍රපටියක් විවෘත කරන්න. මිනිස් උපසිරැසි (PirateLK, Zoom, Baiscope, SubZ,
   OpenSubtitles, TheSubtitleDB) පළමුව ලැබෙනවා; නැත්නම් ස්වයංක්‍රීය පරිවර්තනයක් ලැබෙනවා —
   ඉංග්‍රීසි පළමුව; ඉංග්‍රීසිවත් නැත්නම් හින්දි / අනෙක් ලංකා භාෂාව / ස්පාඤ්ඤ / ප්‍රංශ /
   කොරියානු / ජපන් සිට කෙළින්ම පරිවර්තනය. Cold cache එකකදී තත්පර 10–25ක් "translating…"
   පෙනෙනවා, ඊට පස්සේ උපසිරැසි පැමිණෙනවා. ඉන් පසුහරි: මිලි තත්පර 50ට අඩුවෙන් — සදාකාලිකවම.

**අමතර — ශ්‍රී ලංකා TV (අවශ්‍ය නම්):** Settings → Sources → **Add an index by link** →
- `https://raw.githubusercontent.com/dictationb1/srilanka-anantplay/main/index.json`
  (ශ්‍රී ලංකා TV සහ Sites දර්ශකය — category/language නාලිකා playlists + නිල live අඩවි), හෝ
- `https://<your-worker>/index.json` (**Bridge ඒකාබද්ධ දර්ශකය** — bridge මූලාශ්‍ර **සහ** එම
  ශ්‍රී ලංකා TV මූලාශ්‍ර එකම link එකකින්).

දෙකම v2.27.1 හි දැඩි වලංගුකරණයට (#38) ගැලපේ. Tab 1 එකේ URL තුනටම 1-tap Copy බොත්තම් ඇත.

### 4 · තත්පර 30කින් පරීක්ෂා කරන්න
```bash
curl -s https://<your-worker>/manifest.json                     # Stremio v3 manifest
curl -s https://<your-worker>/subtitles/movie/tt0468569.json    # AnantPlay එකට ලැබෙන ශ්‍රේණිගත ලැයිස්තුව
curl -s https://<your-worker>/health | head -c 300              # ok · storage: kv · sources 9
```

### 5 · Dashboard එකේ tabs හතර
| Tab | කාර්යය |
| --- | --- |
| **1 · සැකසුම** | **URL තුනම** එක් tap එකකින් copy (Subtitle Addon · ශ්‍රී ලංකා TV & Sites දර්ශකය · Bridge ඒකාබද්ධ දර්ශකය), live තත්ත්වය, මූලාශ්‍ර ශ්‍රේණිය |
| **2 · පෙර-පරිවර්තනය** | නමෙන්/IMDb එකෙන් සොයා චිත්‍රපටිය විවෘත කිරීමට **පෙර** සිංහල + දෙමළ ස්ථිර කෑෂ් එකට පරිවර්තනය |
| **3 · Whisper** | clip/track එකක් (MB 10 දක්වා) upload කර කාලගත වූ `.srt` එකක් + සිංහල/දෙමළ පරිවර්තනය; IMDb id එකක් දුන්නොත් **හැම AnantPlay user කෙනෙකුටම** එය ලැබේ |
| **4 · ගැටලු විසඳුම සහ වාර්තාව** | `/api/diag` වෙතින් live bridge/provider තත්ත්වය (circuit breakers), මූලාශ්‍ර 9ක අවසන් තත්ත්වය + සීමිත 25-event දෝෂ ලොගය; **1-Tap රෝගනිර්ණය** (ඕනෑම නමක් / IMDb id / නාලිකාවක් + තිරයේ පෙනුණු දෝෂය, උදා: `HTTP 451`); **1-tap Copy Troubleshooting Report** — යතුරු/tokens/IP කිසිවක් නැති පෞද්ගලිකත්වය-රැකූ Markdown වාර්තාවක්, [නිල AnantPlay GitHub issue](https://github.com/AnantPlay/android/issues) එකකට කෙළින්ම paste කළ හැක |

---

## ආකාරය B — LAN / Termux (cloud එකක් නැතුව, විධානයකින්)

එකම Wi-Fi එකේ දුරකථනයකින්/PC එකකින් කෙළින්ම වැඩ කරයි (මිනිස් උපසිරැසි + Groq ශ්‍රව්‍යතාව —
ස්වයංක්‍රීය පරිවර්තනය Worker එකේ පමණි):

```bash
cd anantplay-sinhala-bridge
python3 local-server/server.py          # 0.0.0.0:8765 — LAN URL එක print වේ
```

AnantPlay එකේ: **Settings → Player → Subtitle addon** → `http://<LAN-IP>:8765/manifest.json`
(+ **Auto subtitles = Sinhala/Tamil**). එකම manifest, එකම මිනිස්-උපසිරැසි ලැයිස්තුව, එකම
delivery එක — ස්වයංක්‍රීය-පරිවර්තන entries වලට අවංක **501** පිළිතුරක් (zero-cloud සර්වර් එක
පරිවර්තනය කරන්නේ නැහැ; ඒ සඳහා Worker එක deploy කරන්න). Groq ශ්‍රව්‍යතාව ඔබගේම `X-Groq-Key`
එකෙන් ලබාගත හැකියි.

---

## ගැටලු නිරාකරණය

| රූපය | තේරුම / fix එක |
| --- | --- |
| අලුත් චිත්‍රපටියක "subtitles failed" එක් වරක් | Cold-cache පරිවර්තනය AnantPlay හි තත්පර ~35 budget එක ඉක්මවුණා. නැවත විවෘත කරන්න — රැකියාව background එකේ නිමවෙනවා; අමතර retry patch එක (`pr-patch/02`) budget එක තත්පර ~80 දක්වා පුළුල් කරනවා. |
| `/health` → `status: "degraded"` | `SUBS_KV` bind වෙලා නැහැ — `npx wrangler kv namespace create SUBS_KV` → id එක `wrangler.toml` එකට → නැවත deploy. |
| `/api/status` → chain `[]` | provider කෙනෙක් configure කරලා නැහැ — යතුරු 1ක් දාන්න (`AZURE_TRANSLATOR_KEY` ප්‍රධාන එන්ජිමයි). |
| චිත්‍රපටියක auto entry එකක් නැහැ | කිසිම භාෂාවක මූලාශ්‍රයක් නැති බව ස්ථිරවම ඔප්පු වුණා (`no-source`). Whisper චිත්‍රාගාරය (Tab 3) එක්කද චිත්‍රපටියේ IMDb id එක දීලා උපසිරැසි හදන්න. |
| පරණ TV එකක දෙමළ අකුරු box වගේ | device එකේ දෙමළ font එකක් නැහැ — AnantPlay වෙත optional `pr-patch/01-noto-sans-tamil-font.patch` එක යවන්න. |

---

## ඔබම සත්‍යාපනය කරන්න
```bash
node tests/run-all.js                                                 # 309 PASS / 0 FAIL
python3 -m unittest discover -s tests -p 'local_server_test.py' -v   # 26 OK
node lab/verify_worker_v5_e2e.mjs                                     # 44/44 (real workerd)
```

වැඩි විස්තර: [docs/SETUP-EN.md](SETUP-EN.md) (English) · [docs/RELEASE_REPORT_v5.0.md](RELEASE_REPORT_v5.0.md)
