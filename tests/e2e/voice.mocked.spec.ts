import { expect, test, type Page } from "@playwright/test"
import { failMicrophone, fakeMicrophone, mockBackend, mockSilentScribe, startSession } from "./mocks"

test.describe("microphone problems get specific advice", () => {
  for (const [errorName, message] of [
    ["NotAllowedError", /Microphone access is blocked for this site/],
    ["NotFoundError", /No microphone was found/],
    ["NotReadableError", /may be in use by another app/],
  ] as const) {
    test(errorName, async ({ page }) => {
      await failMicrophone(page, errorName)
      await mockBackend(page)
      await startSession(page)
      await page.getByRole("button", { name: "Start voice conversation" }).click()
      await expect(page.getByRole("region", { name: "Conversation" }).getByRole("alert")).toContainText(message)
      await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible()
    })
  }
})

test("a hands-free turn: listen, think, reply, listen again", async ({ page }) => {
  const backend = await mockBackend(page)
  await page.route("**/api/voice/token", (route) =>
    route.fulfill({ json: { token: "sutkn_test", modelId: "scribe_v2_realtime", validForSeconds: 300 } }),
  )
  // Not real audio: the player fails fast and moves on, which is all this test needs.
  await page.route("**/api/voice/speak", (route) => route.fulfill({ headers: { "Content-Type": "audio/mpeg" }, body: "" }))

  // Stand-in for ElevenLabs Scribe: start a session, then "hear" one sentence.
  await page.routeWebSocket(/api\.elevenlabs\.io/, (ws) => {
    ws.send(JSON.stringify({ message_type: "session_started", session_id: "test", config: {} }))
    setTimeout(() => ws.send(JSON.stringify({ message_type: "partial_transcript", text: "I skipped my" })), 400)
    setTimeout(
      () => ws.send(JSON.stringify({ message_type: "committed_transcript", text: "I skipped my long run today." })),
      800,
    )
    ws.onMessage(() => {})
  })

  await startSession(page)
  await page.getByRole("button", { name: "Start voice conversation" }).click()

  const bar = page.getByRole("group", { name: "Voice conversation" })
  await expect(bar.getByText("Listening…")).toBeVisible()
  // The voice bar also shows the live transcript for a moment; check the chat bubble.
  await expect(page.getByText("You said: I skipped my long run today.")).toBeVisible()
  await expect(page.getByText(/One skipped long run/)).toBeVisible()
  await expect(bar.getByText("Listening…")).toBeVisible()
  expect(backend.chatBodies).toMatchObject([{ message: "I skipped my long run today.", mode: "voice" }])

  await page.keyboard.press("Escape")
  await expect(bar).toBeHidden()
  await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible()
})

test.describe("when no words arrive, the advice depends on what the microphone hears", () => {
  test("a dead microphone is called out, with the reload tip", async ({ page }) => {
    await fakeMicrophone(page, 0)
    await mockBackend(page)
    await mockSilentScribe(page)
    await startSession(page)
    await page.getByRole("button", { name: "Start voice conversation" }).click()
    const bar = page.getByRole("group", { name: "Voice conversation" })
    await expect(bar.getByText("Listening…")).toBeVisible()
    await expect(bar.getByRole("meter", { name: "Microphone level" })).toHaveAttribute("aria-valuenow", "0")
    await expect(bar.getByText(/No sound is reaching your microphone. Reload this page/)).toBeVisible({ timeout: 12_000 })
  })

  test("sound without words gets a gentle nudge instead", async ({ page }) => {
    await fakeMicrophone(page, 0.3)
    await mockBackend(page)
    await mockSilentScribe(page)
    await startSession(page)
    await page.getByRole("button", { name: "Start voice conversation" }).click()
    const bar = page.getByRole("group", { name: "Voice conversation" })
    await expect(bar.getByRole("meter", { name: "Microphone level" })).not.toHaveAttribute("aria-valuenow", "0")
    await expect(bar.getByText(/I can hear sound but no words yet/)).toBeVisible({ timeout: 12_000 })
  })
})

/** Voice mocks: a token, silent speech, and a Scribe socket that plays a script of events. */
async function mockVoice(page: Page, script: Array<[number, object]>, urls: string[] = []) {
  await page.route("**/api/voice/token", (route) =>
    route.fulfill({ json: { token: "sutkn_test", modelId: "scribe_v2_realtime", validForSeconds: 300 } }),
  )
  await page.route("**/api/voice/speak", (route) => route.fulfill({ headers: { "Content-Type": "audio/mpeg" }, body: "" }))
  await page.routeWebSocket(/api\.elevenlabs\.io/, (ws) => {
    urls.push(ws.url())
    ws.send(JSON.stringify({ message_type: "session_started", session_id: "test", config: {} }))
    // Only the first connection hears the script; reconnections stay quiet.
    if (urls.length === 1) for (const [at, event] of script) setTimeout(() => ws.send(JSON.stringify(event)), at)
    ws.onMessage(() => {})
  })
}

const partial = (text: string) => ({ message_type: "partial_transcript", text })
const committed = (text: string) => ({ message_type: "committed_transcript", text })

test.describe("it waits for you to finish your thought", () => {
  test("a short pause mid-sentence doesn't end the turn", async ({ page }) => {
    const backend = await mockBackend(page)
    await mockVoice(page, [
      [400, committed("I went to the market")],
      [800, partial("and bought")],
      [1400, committed("and bought some bread.")],
    ])
    await startSession(page)
    await page.getByRole("button", { name: "Start voice conversation" }).click()
    await expect(page.getByText("You said: I went to the market and bought some bread.")).toBeVisible()
    expect(backend.chatBodies).toMatchObject([{ message: "I went to the market and bought some bread.", mode: "voice" }])
  })

  test("after an unfinished-sounding pause it waits longer", async ({ page }) => {
    const backend = await mockVoice(page, [
      [400, committed("I was thinking about Leo and")],
      // 1.6 s later: longer than the normal 0.8 s wait, shorter than the 2.5 s for "…and".
      [2000, committed("his new flat in Lisbon.")],
    ]).then(() => mockBackend(page))
    await startSession(page)
    await page.getByRole("button", { name: "Start voice conversation" }).click()
    const bar = page.getByRole("group", { name: "Voice conversation" })
    await expect(bar.getByText("Still listening… take your time")).toBeVisible()
    await expect(page.getByText("You said: I was thinking about Leo and his new flat in Lisbon.")).toBeVisible()
    expect(backend.chatBodies.map((b) => b.message)).toEqual(["I was thinking about Leo and his new flat in Lisbon."])
  })

  test("talking while it's preparing a reply makes it listen again", async ({ page }) => {
    const backend = await mockBackend(page)
    // A slow first reply, so there's time to keep talking while it's "thinking".
    let first = true
    await page.route("**/api/chat", async (route) => {
      if (first) {
        first = false
        await new Promise((resolve) => setTimeout(resolve, 2500))
      }
      await route.fallback()
    })
    await mockVoice(page, [
      [400, committed("Tell me something.")],
      [1800, partial("About my brother")],
      [2400, committed("About my brother Leo.")],
    ])
    await startSession(page)
    await page.getByRole("button", { name: "Start voice conversation" }).click()
    await expect(page.getByText("You said: About my brother Leo.")).toBeVisible({ timeout: 10_000 })
    // The slow first reply finishes last, so compare without order.
    await expect.poll(() => backend.chatBodies.map((b) => b.message).sort()).toEqual(["About my brother Leo.", "Tell me something."])
    await expect(page.getByRole("group", { name: "Voice conversation" }).getByText("Listening…")).toBeVisible()
  })
})

test("the pause setting is remembered and sent to the speech service", async ({ page }) => {
  await mockBackend(page)
  const urls: string[] = []
  await mockVoice(page, [], urls)
  await startSession(page)
  await page.getByRole("button", { name: "Start voice conversation" }).click()
  const bar = page.getByRole("group", { name: "Voice conversation" })
  await expect(bar.getByText("Listening…")).toBeVisible()
  expect(urls.at(-1)).toContain("vad_silence_threshold_secs=1.6")

  await bar.getByLabel("How long to wait when you pause").selectOption("patient")
  await expect.poll(() => urls.at(-1)).toContain("vad_silence_threshold_secs=2.4")

  await page.keyboard.press("Escape")
  await page.reload()
  await page.getByRole("button", { name: "Start voice conversation" }).click()
  await expect(bar.getByLabel("How long to wait when you pause")).toHaveValue("patient")
  await expect.poll(() => urls.at(-1)).toContain("vad_silence_threshold_secs=2.4")
})
