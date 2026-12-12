// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from "vitest";
import { cleanup, render, screen, fireEvent } from "@testing-library/react";
import Input from "@/shared/components/Input.js";

afterEach(cleanup);

// Behavior tests for the shared Input primitive: label association (generated
// id), error/hint description wiring, required forwarding and the clear
// button ported from upstream ec3120ce/f8fd61aa.
describe("Input label association", () => {
  it("associates the label with the input via a generated id when no id is given", () => {
    render(<Input label="API Key" value="x" onChange={() => {}} />);
    const input = screen.getByLabelText("API Key");
    expect(input.id).toBeTruthy();
    expect(document.querySelector("label").getAttribute("for")).toBe(input.id);
  });

  it("respects an explicit id prop", () => {
    render(<Input label="Name" id="custom-name" value="" onChange={() => {}} />);
    expect(screen.getByLabelText("Name").id).toBe("custom-name");
  });

  it("marks required inputs and forwards required to the element", () => {
    render(<Input label="Token" required value="" onChange={() => {}} />);
    const input = screen.getByLabelText(/Token/);
    expect(input.required).toBe(true);
    expect(input.getAttribute("aria-required")).toBe("true");
  });
});

describe("Input error/hint wiring", () => {
  it("describes the input by its error and flags aria-invalid", () => {
    render(<Input label="Token" error="Required" value="" onChange={() => {}} hint="hidden hint" />);
    const input = screen.getByLabelText("Token");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    const describedBy = input.getAttribute("aria-describedby");
    expect(describedBy).toContain("-error");
    expect(describedBy).not.toContain("-hint");
    expect(input.getAttribute("aria-errormessage")).toBe(describedBy.trim().split(/\s+/)[0]);
    expect(screen.getByRole("alert").textContent).toContain("Required");
  });

  it("describes the input by its hint when there is no error", () => {
    render(<Input label="Token" hint="Paste it here" value="" onChange={() => {}} />);
    const input = screen.getByLabelText("Token");
    expect(input.getAttribute("aria-invalid")).toBeNull();
    expect(input.getAttribute("aria-describedby")).toContain("-hint");
  });
});

describe("Input clear button", () => {
  it("shows Clear only for non-empty controlled inputs and clears via onChange", () => {
    const onChange = vi.fn();
    const { rerender } = render(<Input label="Token" value="" onChange={onChange} />);
    expect(screen.queryByRole("button", { name: "Clear" })).toBeNull();

    rerender(<Input label="Token" value="abc" onChange={onChange} />);
    const clear = screen.getByRole("button", { name: "Clear" });
    fireEvent.click(clear);
    expect(onChange).toHaveBeenCalledWith({ target: { value: "" } });
    // Refocuses the field after clearing.
    expect(document.activeElement).toBe(screen.getByLabelText("Token"));
  });

  it("hides Clear for disabled, readOnly and uncontrolled inputs", () => {
    const onChange = () => {};
    const { rerender } = render(<Input label="A" value="x" onChange={onChange} disabled />);
    expect(screen.queryByRole("button", { name: "Clear" })).toBeNull();

    rerender(<Input label="A" value="x" onChange={onChange} readOnly />);
    expect(screen.queryByRole("button", { name: "Clear" })).toBeNull();

    rerender(<Input label="A" value="x" />);
    expect(screen.queryByRole("button", { name: "Clear" })).toBeNull();
  });
});
