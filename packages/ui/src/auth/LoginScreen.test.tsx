import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient } from "@tanstack/react-query";
import { CoreClient, CoreProvider, nullHost, type HostAdapter } from "@fabdesk/client-core";
import { LoginScreen } from "./LoginScreen";

function render(host: Partial<HostAdapter>) {
  const qc = new QueryClient();
  try {
    return renderToStaticMarkup(
      <CoreProvider client={new CoreClient({ baseUrl: "http://test.invalid", token: "test" })} host={{ ...nullHost, ...host }} queryClient={qc}>
        <LoginScreen />
      </CoreProvider>,
    );
  } finally { qc.clear(); }
}

const setLocalAuth = async () => {};

test("a packaged desktop build offers local use up front, without the staging password form", () => {
  const html = render({ devBuild: false, setLocalAuth });
  expect(html).toContain("Sign in with fabPlane");
  expect(html).toContain("Skip and run local mode");
  expect(html).not.toContain("Sign in with password");
});

test("a dev build offers both local use and the staging password form", () => {
  const html = render({ devBuild: true, setLocalAuth });
  expect(html).toContain("Skip and run local mode");
  expect(html).toContain("Sign in with password");
});

test("a host that cannot switch the core to local mode does not offer it", () => {
  expect(render({ devBuild: false })).not.toContain("Skip and run local mode");
});

test("the sign-in screen offers updates where the host can check for them", () => {
  const checks = { updateStatus: async () => null, checkForUpdates: async () => { throw new Error("unused"); } };
  expect(render(checks)).toContain("Check for updates");
  expect(render({})).not.toContain("Check for updates");
});
