import { popToRoot } from "@raycast/api";
import { Setup } from "./setup";

export default function TextShiftSettings() {
  return <Setup onCancel={() => void popToRoot()} />;
}
