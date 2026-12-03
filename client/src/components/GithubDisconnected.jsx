import { useLocation } from "react-router-dom";
import { loginUrl } from "../auth.jsx";

// Shown to a member whose GitHub token is gone or was rejected by GitHub.
// Logging in again saves a new token and brings them back to this page.
export default function GithubDisconnected() {
  const { pathname } = useLocation();
  return (
    <p className="status status-error notice-row" role="status">
      <span>GitHub is disconnected. Log in again to keep your pull requests updating.</span>
      <a className="button button-small" href={loginUrl(pathname)}>
        Log in with GitHub
      </a>
    </p>
  );
}
