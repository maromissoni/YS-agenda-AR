Hunt detector (Teachable Machine format: model.json + weights.bin + metadata.json).
MobileNetV2 image features (ONNX Model Zoo, Apache License 2.0) plus a part trained on:
- videos of the pen and of the room without it,
- 5 photos of the toy car (Nevera), 5 photos of the light bulb in its holder, 3 photos of the rolled-up black tie,
  and short videos of the bulb and the tie filmed on the venue desk (Dec 2026), each shown in many zooms, angles and lights,
- parts of those photos without the object (same sofa, same desk).
Classes: Nothing, Pen, Car, Bulb, Tie. See README.md, "The object detector".
