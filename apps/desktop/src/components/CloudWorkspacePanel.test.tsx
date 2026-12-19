import { fireEvent, render, screen } from "@testing-library/react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { CloudWorkspaceController } from "../hooks/use-cloud-workspace";
import { CloudWorkspacePanel } from "./CloudWorkspacePanel";

beforeAll(() => {
  if (!Element.prototype.scrollTo) {
    Element.prototype.scrollTo = vi.fn();
  }
});

function makeCloud(overrides: Partial<CloudWorkspaceController> = {}): CloudWorkspaceController {
  return {
    connected: true,
    session: { id: "u1", name: "0x1234…5678" },
    workspaces: [
      {
        id: "w1",
        name: "Team Alpha",
        createdAt: "2026-01-01T00:00:00Z",
        version: 1,
        runtime: "local",
        role: "owner",
        members: [{ userId: "u1", name: "0x1234…5678", role: "owner", joinedAt: "2026-01-01T00:00:00Z" }],
      },
    ],
    active: {
      id: "w1",
      name: "Team Alpha",
      createdAt: "2026-01-01T00:00:00Z",
      version: 1,
      runtime: "local",
      role: "owner",
      members: [{ userId: "u1", name: "0x1234…5678", role: "owner", joinedAt: "2026-01-01T00:00:00Z" }],
    },
    activeId: "w1",
    messages: [],
    files: [],
    loading: false,
    sending: false,
    error: null,
    setActiveId: vi.fn(),
    connect: vi.fn(async () => {}),
    createWorkspace: vi.fn(async () => {}),
    joinWorkspace: vi.fn(async () => {}),
    createInvite: vi.fn(async () => ({ invite: { code: "FW-12345678", expiresAt: "2026-12-31T00:00:00Z" } })),
    updateMemberRole: vi.fn(async () => {}),
    sendMessage: vi.fn(async () => {}),
    saveFile: vi.fn(async () => {}),
    readFile: vi.fn(async () => ({ path: "notes.md", content: "# notes.md\n", version: 1 })),
    refreshActive: vi.fn(async () => {}),
    ...overrides,
  };
}

describe("CloudWorkspacePanel IME Enter handling", () => {
  it("ignores Enter in the chat composer during IME composition", () => {
    const cloud = makeCloud();
    render(<CloudWorkspacePanel cloud={cloud} />);
    const textarea = screen.getByPlaceholderText("Message Team Franklin…");
    fireEvent.change(textarea, { target: { value: "こんにちは" } });

    fireEvent.keyDown(textarea, { key: "Enter", isComposing: true });
    fireEvent.keyDown(textarea, { key: "Enter", keyCode: 229 });
    expect(cloud.sendMessage).not.toHaveBeenCalled();

    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(cloud.sendMessage).toHaveBeenCalledTimes(1);
    expect(cloud.sendMessage).toHaveBeenCalledWith("こんにちは");
  });

  it("ignores Enter in the new shared file input during IME composition", () => {
    const cloud = makeCloud();
    render(<CloudWorkspacePanel cloud={cloud} />);
    fireEvent.click(screen.getByRole("button", { name: /Open shared files/i }));
    const input = screen.getByLabelText("New file path");
    fireEvent.change(input, { target: { value: "メモ.md" } });

    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    expect(cloud.saveFile).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: "Enter" });
    expect(cloud.saveFile).toHaveBeenCalledTimes(1);
    expect(cloud.saveFile).toHaveBeenCalledWith("メモ.md", "# メモ.md\n\nCreated by 0x1234…5678.\n");
  });
});
