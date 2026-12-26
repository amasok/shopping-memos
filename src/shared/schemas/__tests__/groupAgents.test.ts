import { describe, expect, it } from "vitest"
import { groupAgentsAccessInputSchema, setGroupAgentsDeleteInputSchema } from "../groupAgents"
import { joinByQrInputSchema, requestJoinInputSchema } from "../groupInvites"

const groupId = "22222222-2222-4222-8222-222222222222"
const bytes32 = "A".repeat(43)
const access = { groupId, keyId: "A".repeat(16), accessValue: bytes32 }

describe("外部のエージェントの設定の入力（#428）", () => {
  it("削除の許しは、オンにするときだけ通行の値が要る", () => {
    expect(setGroupAgentsDeleteInputSchema.safeParse({ groupId, allowed: false }).success).toBe(true)
    expect(setGroupAgentsDeleteInputSchema.safeParse({ groupId, allowed: true }).success).toBe(false)
    expect(setGroupAgentsDeleteInputSchema.safeParse({ groupId }).success).toBe(false)
  })

  it("オンと許可は、通行の値がなければ断る", () => {
    expect(groupAgentsAccessInputSchema.safeParse(access).success).toBe(true)
    expect(groupAgentsAccessInputSchema.safeParse({ groupId }).success).toBe(false)
    expect(groupAgentsAccessInputSchema.safeParse({ ...access, extra: 1 }).success).toBe(false)
  })

  it("参加の「見せた」印は、true か、付けないかだけを受ける", () => {
    const publicKey = `B${"A".repeat(86)}`
    const request = { inviteId: groupId, identityProof: bytes32, publicKey }
    const mark = joinByQrInputSchema.shape.agentsAcknowledged
    for (const field of [requestJoinInputSchema.shape.agentsAcknowledged, mark]) {
      expect([true, undefined, false, "true"].map((value) => field.safeParse(value).success)).toEqual([
        true, true, false, false,
      ])
    }
    expect(requestJoinInputSchema.safeParse({ ...request, agentsAcknowledged: true }).success).toBe(true)
    expect(requestJoinInputSchema.safeParse(request).success).toBe(true)
  })
})
