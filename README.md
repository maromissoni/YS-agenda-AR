# Youth Speak AR – free web app

An AR agenda and scavenger hunt that runs in the phone's browser (Safari on iPhone, Chrome on Android). No app store, no fees.

**The flow:** point at the floor for a few seconds, then aim the dot where the wall meets the floor and tap **Place here** → the Youth Speak logo animates in, pinned in that spot in the room, and keeps looping → tap the logo → the agenda opens → tap a session for its brief and directions. Walk around it, even behind it: it stays where you put it.

**Line around a person:** as soon as the camera is on, point it at someone. A patterned Youth Speak line (purple with running white stripes) winds around them: a spiral round the head, out along each arm and back, down the body and in figure-eights between the legs. Where it goes behind the person it is hidden, so it looks like it wraps around them, and it follows them as they move. No button needed; it works before and after placing the agenda.

**Portal (switched off for now):** rings that burst out of the logo and swirl around a person. The code is still in `app.js`, just not used. To bring it back: in `app.js`, remove the `//` in front of `buildPortal(scene);` and in front of the lines marked `PORTAL` (in `updateChrome()` and under "wire up"), and in `index.html` remove the `<!--` and `-->` around the Portal and Take photo buttons.

**Scavenger hunt:** point the camera at the real pen. An image model trained on your pen videos recognises it, and Penkala's panel appears.

Everything is free: hosting (GitHub Pages), world tracking (8th Wall XR Engine, free licence), 3D (three.js, MIT), object recognition (TensorFlow.js, Apache 2.0) and the Lato font (Open Font License). All of it is included in this folder.

## Update the version that is already online

1. If they are still there from older versions, delete `lib/mindar`, `markers`, `print`, `targets.mind` and `lib/three/addons` in your repository (… menu → Delete). They are no longer used.
2. Click **Add file → Upload files**, select **everything inside this folder** (Cmd+A) and drag it in. Use Chrome so the folders upload too.
3. Click **Commit changes**. Wait 1–2 minutes and reload the link on your phone. The start screen shows **Version v14**.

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

## The person finder (line around a person)

`person-model` holds MoveNet Lightning (Google, Apache License 2.0; TensorFlow.js version from the Human library's model collection, MIT). About 9 times a second it finds 17 body points of one person (head, shoulders, elbows, wrists, hips, knees, ankles). It runs only on the phone: no picture is sent anywhere or stored. It starts a few seconds after the camera, once the room tracking has settled (about 5 MB to load the first time), and pauses while a panel is open or the pen is being searched for.

- It follows one person at a time. In a group, it picks whoever it sees most clearly.
- The line only goes round the parts it can see: if the legs are out of the picture, it skips them.
- Hiding the line behind the person uses a simple body shape, so it is approximate at the edges.
- To change the line, see *the line around a person* in `app.js`: `LINE_COLOURS` (colours), `LINE_LOOP_S` (seconds per round, larger = slower), `LINE_LENGTH` (how much of the route is drawn at once), `KP_SMOOTH_MS` (larger = calmer but follows more slowly). The width follows the person's size on screen.

## The pen detector

The `pen-model` folder already contains a detector trained on your two videos: the blue-capped ballpoint on the office desk, and the office without it. In a test with those videos as the camera, it ignored about 30 seconds of the room and recognised the pen about 3 seconds after it came into view.

**What it has learned, and what not yet**
- It only saw the pen lying on that white desk. It may miss it somewhere very different (a dark shelf, in someone's hand, in dim light).
- This is an ordinary blue-capped ballpoint, so it may also react to other pens of the same kind. At the forum, use a pen nobody else will have, or keep similar pens away from the hiding spot.
- It must see the pen in the middle of the screen for about a second before it counts.
- It loads when you open the scavenger hunt (a few seconds the first time), so it never disturbs the agenda tracking.

**To improve it**, film 20–30 seconds of the pen in its real hiding spot at the venue (different angles and distances, keep it near the middle), plus 20–30 seconds of the same area without it, and have it retrained.

**Tuning:** if it triggers on the wrong things, raise `huntConfidence` in `content.json` (for example 0.95). If it misses the real pen, lower it (for example 0.8).

**Other objects:** the detector has the classes **Pen** and **Nothing**. The tie, parachute and torpedo need their own videos and a retrain before they can be found.

**Do it yourself instead (optional):** a model made in Google Teachable Machine (teachablemachine.withgoogle.com → Image Project → classes **Pen** and **Nothing** → Train → Export → Tensorflow.js) works too. Upload its `model.json`, `metadata.json` and `weights.bin` into `pen-model`, replacing these.

## Change the content (no code)

Edit `content.json` on GitHub: open the file, click the pencil icon, change the text, click **Commit changes**.

- **forumTitle**: the big title on the agenda.
- **sessions**: `title`, `room`, `time`, `speaker`, `brief`. Add or remove sessions; the card grows to fit.
  `ahead` and `side` place the room on the directions map, in metres, with your back to the agenda:
  `ahead` = metres straight ahead, `side` = metres to the right (negative = to the left).
- **hunt**: the name, points, character line, fact and video of each object, and `modelClass`, the class name in the pen detector.
- **huntModel**, **huntConfidence**: where the detector is, and how sure it must be (see above).

## Change the logo animation

Phone browsers cannot play a video with a see-through background, so `logo/intro.mp4` (plays once) and `logo/loop.mp4` (repeats) each hold two black-and-white shapes side by side: the left half is where the purple goes, the right half is where the white megaphone goes. The app rebuilds the logo from them. `logo/logo.png` is the still fallback. Send new After Effects exports over to have them converted the same way.

## Add the hunt videos

Export an `.mp4` (H.264, 16:9, under about 20 seconds and 10 MB), name it `hunt_pen.mp4` and upload it into the `videos` folder. The other objects use `hunt_tie.mp4`, `hunt_parachute.mp4` and `hunt_torpedo.mp4`.

## Files

| File | What it is |
| --- | --- |
| `index.html`, `style.css`, `app.js` | The app |
| `content.json` | Agenda, hunt objects and settings – edit this |
| `pen-model/` | The pen detector (trained on your videos) |
| `logo/` | The logo animations and still |
| `fonts/` | Lato |
| `videos/` | Hunt character videos |
| `lib/xr/` | 8th Wall XR Engine (world tracking) and its licence – do not edit |
| `pen-worker.js` | Runs the pen detector in the background so it never slows down the AR view |
| `person-model/`, `person-worker.js` | The person finder for the line around a person (MoveNet), also in the background |
| `lib/three/`, `lib/tf/` | three.js and TensorFlow.js – do not edit |
| `manifest.webmanifest`, `icons/` | Lets people add the app to their home screen |

## Credits

This product includes the XR Engine software developed by Niantic Spatial, Inc. Copyright © 2026 Niantic Spatial, Inc. Licensed under the XR Engine License Agreement (`lib/xr/LICENSE`), which includes the disclaimer of warranties. The licence allows free use as part of a larger project like this one; keep this notice and the licence file with the app.

The pen detector is built on MobileNetV2 from the ONNX Model Zoo (Apache License 2.0).

The person finder is MoveNet SinglePose Lightning by Google (Apache License 2.0), converted for TensorFlow.js in @vladmandic/human-models (MIT).
