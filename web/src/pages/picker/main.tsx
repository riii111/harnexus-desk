import { Sunset } from "lucide-react";
import { createRoot } from "react-dom/client";

import { TaskSelection } from "../../features/task-selection/task-selection";
import { DeskHeader, useTheme } from "../../shared/ui/desk-header";

import "../../shared/styles/style.css";
import "./picker.css";

function Picker() {
  const theme = useTheme();

  return (
    <div className="planner" data-theme={theme.name}>
      <DeskHeader title="明日の予定" icon={<Sunset />} theme={theme} />
      <TaskSelection />
    </div>
  );
}

createRoot(document.getElementById("picker")!).render(<Picker />);
