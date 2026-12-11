import { expect, test } from "bun:test";
import { OpenSharedProjectQueue } from "./open-shared-project";
test("queues a share through cold startup and ignores unrelated catalog arguments", () => {
  const queue = new OpenSharedProjectQueue();
  expect(queue.offer(["--foo", "fabplane://share/share_0123456789abcdef"])).toEqual({
    shareId: "share_0123456789abcdef",
  });
  expect(queue.offer("fabplane://open?catalog=foostan/crkbd")).toBeNull();
  expect(queue.take()).toEqual({ shareId: "share_0123456789abcdef" });
  expect(queue.take()).toBeNull();
});

test("queues authenticated project intents without accepting credentials, arbitrary hosts or query data",()=>{
 const q=new OpenSharedProjectQueue(),id="13d40081-c953-42ce-bbed-a90e8eedf709";
 expect(q.offer(`fabplane://project/${id}`)).toEqual({projectId:id});expect(q.take()).toEqual({projectId:id});
 expect(q.offer(`https://app.fabplane.com/projects/${id}`)).toEqual({projectId:id});q.take();
 for(const url of [`fabplane://project/not-a-uuid`,`fabplane://project/${id}?token=secret`,`https://evil.test/projects/${id}`,`fabplane://user:pass@project/${id}`])expect(q.offer(url)).toBeNull();
});

test("queues exact local board links without accepting filesystem paths or link extras", () => {
  const queue = new OpenSharedProjectQueue();
  const projectId = "prj_mvr2ofe307592e4a2e";
  const pcbSha256 = "a".repeat(64);
  const link = `fabplane://board/${projectId}/lcd/${pcbSha256}`;
  const expected = { localBoard: { projectId, instanceId: "lcd", pcbSha256 } };
  expect(queue.offer(["--flag", link])).toEqual(expected);
  expect(queue.take()).toEqual(expected);
  expect(queue.take()).toBeNull();
  for (const invalid of [
    link + "?path=/tmp/board.kicad_pcb",
    link + "?token=secret",
    link + "#view",
    link + "/",
    link + "\n",
    link.replace("/lcd/", "/%2e%2e/"),
    link.replace("/lcd/", "/a/b/"),
    link.replace("/lcd/", "/a%2Fb/"),
    link.replace("://board/", "://user@board/"),
    link.replace("://board/", "://board:4173/"),
    link.replace("fabplane://board", "https://app.fabplane.com/board"),
    link.replace(projectId, "13d40081-c953-42ce-bbed-a90e8eedf709"),
    link.replace(pcbSha256, "a".repeat(63)),
    link.replace(pcbSha256, pcbSha256.toUpperCase()),
  ]) expect(queue.offer(invalid)).toBeNull();
  expect(queue.take()).toBeNull();
});
