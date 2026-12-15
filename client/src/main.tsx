import React from "react";
import ReactDOM from "react-dom/client";
import dayjs from "dayjs";
import "dayjs/locale/zh-cn";
import App from "./Application";

dayjs.locale("zh-cn");

class StartupBoundary extends React.Component<React.PropsWithChildren, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidMount() { window.dispatchEvent(new Event('rightdata:mounted')); }
  render() {
    return this.state.failed
      ? <div className="boot-shell boot-failed" role="alert">界面加载失败<button onClick={() => window.location.reload()}>重新加载</button></div>
      : this.props.children;
  }
}

document.addEventListener("contextmenu", event => event.preventDefault(), true);

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <StartupBoundary><App /></StartupBoundary>
  </React.StrictMode>,
);
