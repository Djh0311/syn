// v0.3.7 Stage 2: zero-business chart primitives now live in ui/StatTile (shared by Ops + Audit).
// Kept as a feature-local re-export so features/ops modules keep their short import path.
export {
  CountdownBar,
  Donut,
  DonutGauge,
  LevelBar,
  StatTile,
  StatusStrip,
  availabilityTone,
  daysTone,
  loadTone,
  toneBg,
  toneBorder,
  toneText,
  type Tone,
} from "../../ui/StatTile";
