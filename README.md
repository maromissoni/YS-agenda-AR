# Youth Speak AR – free web app

An AR agenda and scavenger hunt that runs in the phone's browser (Safari on iPhone, Chrome on Android). No app store, no fees.

**The flow:** point at the floor for a few seconds, then aim the dot where the wall meets the floor and tap **Place here** → the Youth Speak logo animates in, pinned in that spot in the room, and keeps looping → tap the logo → the agenda opens → tap a session for its brief and directions. Walk around it, even behind it: it stays where you put it.

**AR directions:** on a session's brief, tap **Directions to the room**. The screen says *Look at the floor for the Youth Speak QR code*: aim the square at a **floor sheet** (A4, QR code flat on the floor) or a **wall sign** and the app finds where you are and which way you face. A row of big **Astro-purple arrowheads** (just the pointed part, like the logo's arrow) then lies on the floor along the route; the **yellow tip** of each one pulses, and the pulse runs towards the door. They stay where they are until you scan the next sign, which redraws them from your new position. Only the next ~5–8 m are drawn, so any phone drift is hardly visible. If the phone loses tracking (the picture jumps), the arrows hide and ask for a new scan. Hold the phone tilted down to see them. **Show map** opens the floor plan as a backup. Rooms not on the floor plan (now Room 6 and Room 10) still get the simple map.

**Tesla:** for the light bulb, Nikola Tesla appears next to it like Penkala does, talking with subtitles ("Thank you for turning on my light bulb…"). He is made from the 1890 photo and the voice recording: his jaw moves with the voice and his head moves a little (`videos/tesla.mp4`). The detector now knows the light bulb in its holder (trained from 5 photos).

**Mosaic stickers:** all the time, pieces of the Youth Speak mosaic (drop, leaf, quarter, half, circle, ring, square, dot) in the identity colours pop up on the floor and on the walls around you, stay a few seconds and fade. On the wall the agenda is on (once placed) and on any surface the room tracking finds. Change them in *mosaic stickers* in `app.js`: `TILE_EVERY_MS` (how often), `TILE_MAX` (how many at once), `TILE_LIFE_MS`, `TILE_SIZE_M`.

**The car:** point the camera at the toy car. "You found Nevera" appears, and A cyan hologram of a car scans in on it from the ground up, turns into the real car in the toy's colours (blue, white wheels), revs, raises its wing and launches away from you across the room: the Nevera animation (`models/car.glb`, converted from the Blender/Unity version). **+100 points** pops up above it. `modelScreen` in `content.json` sets how big it is drawn: its length as a part of the screen's width at the toy (0.95 = almost the whole width; bigger number = bigger car).

**Live leaderboard:** each player picks a nickname the first time they open the leaderboard. Points are saved in a free Firebase database (project **YouthSpeak AR**, Cloud Firestore, collection `scores`) and the list updates by itself on every phone. The database only accepts a name and 0–2000 points per phone and nothing can be deleted from the app; to remove a player (for example after testing), open console.firebase.google.com → YouthSpeak AR → Firestore → `scores` → the entry → Delete document.

**Megaphone:** point the phone at a guest. When the camera sees their hand (raise it to "take" the megaphone), the megaphone from the Youth Speak logo appears in it (white with a purple outline, like a sticker), follows the hand and points away from their face. When the guest opens their mouth and talks, the phone's microphone picks up their voice and plays it **loud through the phone's speaker** with a megaphone sound, while the logo's sound arcs and mosaic tiles burst out of the megaphone. No button needed. The first time, the phone asks for the microphone: tap **Allow**. Nothing is recorded or sent anywhere; the voice goes straight from the microphone to the speaker, and only while the guest's mouth is open.

**Line around a person (switched off for now):** the patterned line that wound around a person. The code is still in `app.js`: to bring it back, remove the `//` in front of `drawBodyLine();` (marked `LINE`).

**Portal (switched off for now):** rings that burst out of the logo and swirl around a person. The code is still in `app.js`, just not used. To bring it back: in `app.js`, remove the `//` in front of `buildPortal(scene);` and in front of the lines marked `PORTAL` (in `updateChrome()` and under "wire up"), and in `index.html` remove the `<!--` and `-->` around the Portal and Take photo buttons.

**Scavenger hunt:** point the camera at the real pen. An image model trained on your pen videos recognises it, and Slavoljub Penkala appears **in the room, right next to the pen**: life-size (head and shoulders), in the video's own colours, standing on the same surface as the pen with a soft shadow under him. He is placed just far enough away to fit on the screen next to the pen, stays in that spot and turns to face you as you walk around him. **+100 points** pops up above his head (added straight away, only once per object). The subtitles stay fixed at the bottom of the screen; if he is off the screen, a note says which way to turn. At the end: **Keep scanning** or **Hunt list**. **Skip** stops him early.

**Look:** everything follows the YouthSpeak identity V02 "Mozaik": Astro purple #7552CC, Palinić purple #371A69 for text, Marshmallow #AD8AFF, Zlatna #FFC83D and Narančasta #FF914D as accents, Lavanda #F3EFFF as background, mosaic tiles, the "YOUTH SPEAK | powered by AIESEC" lockup. Headlines are in Unbounded ExtraBold (the font embedded in the guidelines PDF), labels in Raleway ExtraBold caps, text in Lato.

Everything is free: hosting (GitHub Pages), world tracking (8th Wall XR Engine, free licence), 3D (three.js, MIT), object recognition (TensorFlow.js, Apache 2.0) and the Lato, Unbounded and Raleway fonts (Open Font License). All of it is included in this folder.

## Update the version that is already online

1. If they are still there from older versions, delete `lib/mindar`, `markers`, `print`, `targets.mind` and `lib/three/addons` in your repository (… menu → Delete). They are no longer used.
2. Click **Add file → Upload files**, select **everything inside this folder** (Cmd+A) and drag it in. Use Chrome so the folders upload too.
3. Click **Commit changes**. Wait 1–2 minutes and reload the link on your phone. The start screen shows **Version v27**.

The first visit downloads about 9 MB (the AR engine), so use Wi-Fi the first time.

## Try it on your phone

1. Open the link, tap **Start**, and allow the camera. On iPhone also tap **Allow** for motion access: the app needs it to track the room.
2. **Point the camera at the floor** and move the phone slowly from side to side. The engine learns the room from the floor much better than from a plain wall. **Place here** stays greyed out until the tracking is steady (usually 2–5 seconds).
3. When the banner says *Aim the dot where the wall meets the floor*, tilt the phone down until the dot sits on the line between the floor and the wall. The label under the dot shows the distance (for example *wall at 2.3 m*) and the dot turns solid. Tap **Place here**: the logo appears on the wall at eye height, exactly at that distance, so it stays on the wall when you walk around.
4. Tap the logo to open the agenda. Tap it again, or **Close agenda**, to fold it away. **Move here** places it somewhere else.

**Good to know**
- Aiming at the bottom of the wall matters: the floor is what the camera measures best. If the agenda is placed at the wrong distance (in front of or behind the wall), it seems to slide over the wall when you move. If the label says *aim lower*, the dot is not on the floor yet; the app then falls back to points it can see on the wall, or 1.5 m.
- Tracking is steadiest in good light with some objects in view (floor, furniture, doors). In a bare white corridor it can drift.
- When placed, the agenda card fills about half the screen width (with the brief open, card and brief together fill the screen). Walk closer to read it. To make it bigger or smaller, change `FIT_WIDTH` near the top of `app.js` (0.5 = half the screen width).
- If the banner says *Lost track of the room*, point at the floor or furniture and move slowly; the agenda comes back to its place.

## Change the portal

Near the middle of `app.js`, in the section *the portal*:
- `RING_DESIGNS` lists the rings (front first): the pattern (`checker`, `flower`, `text`, `sunburst`, `logos`, `zigzag`, `stripes`, `dots`), the size of the hole, and two colours. `RING_PALETTE` holds the colours.
- `PORTAL_FRONT_M` is how far the tunnel reaches out from the wall (metres); `PORTAL_CENTRE_M` is the height of its middle near you.

## AR directions: signs and floor plan

- **Print the signs:** `YouthSpeakAR_direction_signs_A5.pdf` (page 1 = where to hang them, pages 2–6 = signs A–E). Print at 100% / actual size: the QR code between the corner marks must measure exactly **10 × 10 cm** (check with a ruler). Matte paper, no glare.
- **Hang them** flat on the wall, not tilted, with the centre of the QR code **1.4 m** above the floor, facing the way page 1 shows. The app uses the size and shape of the QR code to work out where you are standing, so size, height and facing matter.
- Wall signs are links like `…/YS-agenda-AR/?spot=C` (QR 10 cm, centre 1.4 m high). Floor sheets are `…/YS-agenda-AR/?spot=C&floor=1` (A4, QR 17 cm, taped flat in the middle of the corridor; the QR's top edge points the way the plan arrow shows). Print both from the PDFs. Scanned with the normal phone camera, it opens the app; inside the app it gives the floor arrows.
- **The floor plan** is in `content.json` under `navigation`, in metres: `spots` (where each sign hangs, `nx`/`ny` = the way it faces), `nodes` (corridor points and room doors), `edges` (which points connect), `rooms` (room name → its door point). It was measured from the hand sketch (1 grid dot ≈ 1 m). **When you have real distances** (pace them: one step ≈ 0.75 m), update the numbers; the arrows become more accurate. To add a room: add its door point, connect it with an edge, and add it to `rooms` with the same name as in `sessions`.
- If you move a sign or change `qrSizeCm` / `signHeightM`, print the signs again (ask to regenerate the PDF).
- Limits: phone tracking drifts a little over long walks; scanning any sign on the way fixes it. Tracking is best in good light; the floor arrows need the camera to see the floor.

## The megaphone (hand and mouth finder)

`person-model` holds three small models (all Google, Apache License 2.0; TensorFlow.js versions from the Human library's model collection, MIT): **MoveNet Lightning** (17 body points), **MediaPipe Hands lite** (21 hand points, looked for around each wrist) and **MediaPipe Face Mesh** (468 face points, used for the mouth). About 8 times a second they find the guest, their hand and how open their mouth is. Everything runs only on the phone: no picture or sound is sent anywhere or stored. It starts a few seconds after the camera, once the room tracking has settled (about 9 MB to load the first time), and pauses while a panel is open, the pen is being searched for, Penkala is talking or directions are on.

- It follows one person at a time. In a group, it picks whoever it sees most clearly. The megaphone stays in the hand it appeared in.
- The hand is found best when it is raised (wrist above the elbow), facing the camera, 1–3 m away and in good light.
- Every face has its own "closed mouth" (lips, beards): the app learns it while the guest is quiet, so the first second may be less exact.
- **Sound:** the voice only plays while the mouth is open *and* the microphone hears talking, so the room noise and the person holding the phone stay quiet. The phone's own speaker can be heard by its microphone and start to howl: the app turns the volume down by itself when that happens. Keep the phone at arm's length from the guest (not right next to their face) and the phone's volume high.
- iPhone: if the voice comes out quietly (from the ear speaker), update iOS; newer versions let the app keep the sound on the loudspeaker.
- To change it, see *the megaphone* in `app.js`: `MEGA_GAIN` (how loud), `MOUTH_OPEN` / `MOUTH_CLOSE` (how open the mouth must be), `VOICE_MIN_DB` (how loud the voice must be heard), `MEGA_HAND_SCORE` / `MEGA_RAISED_SCORE` (how sure the hand finder must be), `MEGA_WIDTH_M` (size of the megaphone). The pictures are `logo/megaphone.png` and `logo/megaphone-waves.png`, cut out of `logo/logo.png`; to use another drawing, replace them and update `MEGA_PX` / `WAVES_PX` in `app.js` (where the hand holds it, where the bell is).

## The object detector (pen and car)

The `hunt-model` folder contains a detector with three classes: Nothing, Pen and Car. The pen part is trained on your two videos: the blue-capped ballpoint on the office desk, and the office without it. In a test with those videos as the camera, it ignored about 30 seconds of the room and recognised the pen about 3 seconds after it came into view. The car part is trained on your 5 photos of the toy car (shown in many zooms, angles and lights, plus the rest of those photos without the car). In a test that held back one photo at a time, it recognised the car in every held-back photo and never mistook the room or the pen for it. Five photos is not much: if it misses the car at the venue, take 20–30 more photos (or a short video) of it there and have it retrained.

**What it has learned, and what not yet**
- It only saw the pen lying on that white desk. It may miss it somewhere very different (a dark shelf, in someone's hand, in dim light).
- This is an ordinary blue-capped ballpoint, so it may also react to other pens of the same kind. At the forum, use a pen nobody else will have, or keep similar pens away from the hiding spot.
- It must see the pen in the middle of the screen for about a second before it counts.
- It loads when you open the scavenger hunt (a few seconds the first time), so it never disturbs the agenda tracking.

**To improve it**, film 20–30 seconds of the pen in its real hiding spot at the venue (different angles and distances, keep it near the middle), plus 20–30 seconds of the same area without it, and have it retrained.

**Tuning:** if it triggers on the wrong things, raise `huntConfidence` in `content.json` (for example 0.95). If it misses the real pen, lower it (for example 0.8).

**Other objects:** the detector has the classes **Nothing, Pen, Car, Bulb, Tie**. The parachute and torpedo need their own photos and a retrain before they can be found. The bulb and the tie were learned from only a few photos, so they use a lower confidence (`"confidence": 0.8` on their hunt items in `content.json`; the others use `huntConfidence`, 0.9). If one is missed at the venue, send a 20–30 s video of it from all sides and it can be retrained.

**Do it yourself instead (optional):** a model made in Google Teachable Machine (teachablemachine.withgoogle.com → Image Project → classes **Pen** and **Nothing** → Train → Export → Tensorflow.js) works too. Upload its `model.json`, `metadata.json` and `weights.bin` into `hunt-model`, replacing these.

## Change the content (no code)

Edit `content.json` on GitHub: open the file, click the pencil icon, change the text, click **Commit changes**.

- **forumTitle**: the big title on the agenda.
- **sessions**: `title`, `room`, `time`, `speaker`, `brief`. Add or remove sessions; the card grows to fit.
  `ahead` and `side` place the room on the directions map, in metres, with your back to the agenda:
  `ahead` = metres straight ahead, `side` = metres to the right (negative = to the left).
- **hunt**: the name, points, character line, fact and video of each object, and `modelClass`, the class name in the pen detector.
  `character` is who appears when it is found: `name`, `video`, and `subtitles`, a list of `{ "start": 0.75, "end": 2.95, "text": "…" }` (seconds into the video). Fix a word by editing its `text`; move a line by changing `start`/`end`. Objects without a `character` show their `line` and `fact` instead.
- **agendaLabel**: the small caps line above the sessions. **slogan**: the back of the agenda card; `|` starts the second (gold) line. The Croatian original is noted next to it.
- **huntModel**, **huntConfidence**: where the detector is, and how sure it must be (see above).

## Change the logo animation

Phone browsers cannot play a video with a see-through background, so `logo/intro.mp4` (plays once) and `logo/loop.mp4` (repeats) each hold two black-and-white shapes side by side: the left half is where the purple goes, the right half is where the white megaphone goes. The app rebuilds the logo from them. `logo/logo.png` is the still fallback. Send new After Effects exports over to have them converted the same way.

## Add the hunt characters

Like the logo, a character video holds two halves side by side (the app rebuilds him from them, in the room): the left half is the picture, the right half is a black-and-white cut-out (white = keep). That way he appears without a background on every phone. `videos/penkala.mp4` is made this way from the After Effects export (the black background was cut out automatically). For the next characters, send over the export (black or transparent background) and it gets converted the same way, then set `"video": "videos/<name>.mp4"` and its subtitles in `content.json`.

Sound: iPhones only allow sound after a tap. The app prepares the video on the **Start** and **Find the objects** taps; if the phone still blocks it, the character plays silently with a **Tap for sound** button.

## Files

| File | What it is |
| --- | --- |
| `index.html`, `style.css`, `app.js` | The app |
| `content.json` | Agenda, hunt objects and settings – edit this |
| `hunt-model/` | The object detector: pen and car (trained on your videos and photos) |
| `models/car.glb` | The car and its animation (Nevera) |
| `lib/three/loaders`, `utils`, `environments` | three.js add-ons for the car (loading it, its reflections) |
| `logo/` | The logo animations, still and the identity lockups |
| `fonts/` | Lato, Unbounded, Raleway (with their licences) |
| `videos/` | Hunt character videos (picture + cut-out side by side) |
| `lib/xr/` | 8th Wall XR Engine (world tracking) and its licence – do not edit |
| `pen-worker.js` | Runs the pen detector in the background so it never slows down the AR view |
| `qr-worker.js`, `lib/qr/` | Reads the QR codes on the direction signs (jsQR), in the background |
| `person-model/`, `person-worker.js` | The hand and mouth finder for the megaphone (MoveNet, Hands, Face Mesh), also in the background |
| `lib/three/`, `lib/tf/` | three.js and TensorFlow.js – do not edit |
| `manifest.webmanifest`, `icons/` | Lets people add the app to their home screen |

## Credits

This product includes the XR Engine software developed by Niantic Spatial, Inc. Copyright © 2026 Niantic Spatial, Inc. Licensed under the XR Engine License Agreement (`lib/xr/LICENSE`), which includes the disclaimer of warranties. The licence allows free use as part of a larger project like this one; keep this notice and the licence file with the app.

The pen detector is built on MobileNetV2 from the ONNX Model Zoo (Apache License 2.0).

The QR reader is jsQR (Apache License 2.0), included in `lib/qr` with its licence.

The megaphone's finders are MoveNet SinglePose Lightning, MediaPipe Hands (lite) and MediaPipe Face Mesh by Google (Apache License 2.0), converted for TensorFlow.js in @vladmandic/human-models (MIT).

Fonts: Lato (Łukasz Dziedzic), Unbounded (NORD ID) and Raleway (Matt McInerney, Pablo Impallari, Rodrigo Fuenzalida), all SIL Open Font License 1.1 – licences in `fonts/`.

The car is the Nevera model and animation made for the YS Forum (Blender), converted with FBX2glTF and simplified with glTF-Transform (MIT).

**v25 notes**
- **Penkala (and Tesla) now stand on the table and follow the object.** A small tracker follows the pen in the camera picture a dozen times a second; he is put where that spot meets the table, a hand's width behind the pen, with a soft shadow under him, so he stays glued to the pen when you or the pen move. He appears about as wide as the screen at that moment (big), and then keeps that size in the room.
- **The Nevera drives the way the toy faces.** The app finds the blue toy in the camera picture, measures its long axis and tells the nose from the tail by shape (the nose is lower and narrower). Seen straight from the front or the back it can't tell, and then the car simply drives away from you. Best: look at the toy from the side or from above.

**v26 notes (rescanning)**
- **Any sign, any time.** While the arrows are showing you can scan another sign (floor sheet or wall sign) and the arrows redraw from there. No need to stop, and no need to tap *Move here*. The camera now looks at the **whole screen** for the QR code, not only the middle square.
- **Scan next sign** button (next to *Show map*): shows a dashed frame for 15 seconds as a reminder to aim at the next sheet.
- **Lost track?** If the phone's tracking jumps or slips (the picture jumps, the distance to the door leaps, "walking" faster than a person, or poor tracking for a while), the arrows hide and the banner says *Lost track of the room. Scan the nearest QR code on the floor to carry on*. Scanning any sign fixes it. The app no longer says "You've arrived" after such a jump.
- **Floor sheets give the floor level and scale.** The sheet lies on the floor and its size is known (17 cm), so the arrows are put on the real floor and spaced in real metres (this stops them sliding about as you walk). To switch this off: in `content.json` under `navigation` add `"floorScale": false`.
- **Tip:** polished, shiny floors (like the red tiles) are hard for phone tracking. On a long route (e.g. E to Room 1, 24 m) tape an extra sheet halfway along the lower corridor, and scan each one you pass.

**v27 notes (kravata and Tesla)**
- **The kravata:** when the camera finds the rolled-up tie, the big purple 3D kravata (`models/kravata.glb`, the "Purple Kravata 3D" model) pops out of it in a burst of mosaic tiles, spinning up. It hangs there turning and swaying while the story is on screen (+100 beside it), then spins faster and dives back into the real tie with a last burst. It follows the real tie like Penkala follows the pen. The hunt item uses `"popModel": "models/kravata.glb"`; the timing is at the top of the kravata section in `app.js` (TIE_POP_S, TIE_HOLD_S, TIE_DIVE_S) and its size is TIE_SCREEN_H (part of the screen height).
- **Tesla's light bulb:** the camera now finds the bulb, and Tesla appears beside it and talks, like Penkala at the pen.
