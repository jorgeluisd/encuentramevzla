import { ListReviewQueue } from "./list-review-queue";
import type {
  PatientBrief,
  ReviewFlag,
  ReviewQueueReader,
} from "../ports/review-queue-reader";

class FakeReader implements ReviewQueueReader {
  constructor(
    private readonly flags: ReviewFlag[],
    private readonly byDoc: Record<string, PatientBrief[]> = {},
    private readonly briefs: PatientBrief[] = [],
    private readonly hospitals: Record<string, string[]> = {},
  ) {}
  async listOpenFlags(): Promise<ReviewFlag[]> {
    return this.flags;
  }
  async findByDocument(document: string): Promise<PatientBrief[]> {
    return this.byDoc[document] ?? [];
  }
  async loadBriefs(): Promise<PatientBrief[]> {
    return this.briefs;
  }
  async hospitalsOf(patientIds: readonly string[]): Promise<Map<string, string[]>> {
    return new Map(patientIds.map((id) => [id, this.hospitals[id] ?? []]));
  }
}

describe("ListReviewQueue", () => {
  it("brings the same-document candidates for a conflict (excluding itself)", async () => {
    const reader = new FakeReader(
      [{ patientId: "new", name: "ficticio ramona", document: "99000222", reason: "document_conflict" }],
      {
        "99000222": [
          { id: "new", name: "ficticio ramona", document: "99000222" },
          { id: "old", name: "ficticio ramiro", document: "99000222" },
        ],
      },
    );
    const cases = await new ListReviewQueue(reader).execute();
    expect(cases).toHaveLength(1);
    expect(cases[0]!.candidates.map((c) => c.id)).toEqual(["old"]);
  });

  it("recomputes the most similar candidate for a grey-zone case (excluding itself)", async () => {
    const reader = new FakeReader(
      [{ patientId: "g", name: "ejemplo marcelina", document: null, reason: "pending_review" }],
      {},
      [
        { id: "g", name: "ejemplo marcelina", document: null },
        { id: "sim", name: "ejemplo marcelin", document: null },
        { id: "far", name: "carlos gomez", document: null },
      ],
    );
    const cases = await new ListReviewQueue(reader).execute();
    expect(cases[0]!.candidates.map((c) => c.id)).toEqual(["sim"]);
  });

  it("enriches the case and its candidates with their hospitals", async () => {
    const reader = new FakeReader(
      [{ patientId: "new", name: "ficticio ramona", document: "99000222", reason: "document_conflict" }],
      {
        "99000222": [
          { id: "new", name: "ficticio ramona", document: "99000222" },
          { id: "old", name: "ficticio ramiro", document: "99000222" },
        ],
      },
      [],
      { new: ["Hospital X"], old: ["Hospital Y", "Hospital Z"] },
    );
    const cases = await new ListReviewQueue(reader).execute();
    expect(cases[0]!.hospitals).toEqual(["Hospital X"]);
    expect(cases[0]!.candidates[0]!.hospitals).toEqual(["Hospital Y", "Hospital Z"]);
  });
});
