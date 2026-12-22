import { describe, expect, it } from "vitest";
import {
  HUMAN_REVIEW_ANSWERS,
  QUESTION_NOTES_SEPARATOR,
  notesWithImages,
  parseHumanReviewAnswer,
  stripAnswerImages,
  readHumanReview,
  withQuestionNotes,
} from "./human-review.js";

describe("withQuestionNotes", () => {
  it("appends trimmed notes on the separator the parsers split on", () => {
    const encoded = withQuestionNotes(HUMAN_REVIEW_ANSWERS.stop, "  wrong approach  ");
    expect(encoded).toBe(`${HUMAN_REVIEW_ANSWERS.stop}${QUESTION_NOTES_SEPARATOR}wrong approach`);
    expect(parseHumanReviewAnswer(encoded)).toEqual({ verdict: "stop", comment: "wrong approach" });
  });

  it("leaves the value bare when the notes are blank or absent", () => {
    expect(withQuestionNotes("Yes")).toBe("Yes");
    expect(withQuestionNotes("Yes", "   ")).toBe("Yes");
  });
});

describe("parseHumanReviewAnswer", () => {
  it("reads each verdict label back, with and without a comment", () => {
    expect(parseHumanReviewAnswer(HUMAN_REVIEW_ANSWERS.approve)).toEqual({ verdict: "approve" });
    expect(
      parseHumanReviewAnswer(`${HUMAN_REVIEW_ANSWERS.stop}${QUESTION_NOTES_SEPARATOR}wrong approach`),
    ).toEqual({ verdict: "stop", comment: "wrong approach" });
  });

  it("keeps a comment that itself contains the separator whole", () => {
    const comment = `split${QUESTION_NOTES_SEPARATOR}here`;
    expect(
      parseHumanReviewAnswer(`${HUMAN_REVIEW_ANSWERS.iterate}${QUESTION_NOTES_SEPARATOR}${comment}`),
    ).toEqual({ verdict: "iterate", comment });
  });

  it("reads free-form prose as iterate — typing words is not pressing Approve", () => {
    expect(parseHumanReviewAnswer("looks mostly fine but fix the header")).toEqual({
      verdict: "iterate",
      comment: "looks mostly fine but fix the header",
    });
  });

  it("keeps attached-image paths out of the comment the card shows", () => {
    const notes = notesWithImages("crop is off", ["/data/chats/c1/assets/a.png"]);
    expect(notes).toContain("/data/chats/c1/assets/a.png");
    expect(parseHumanReviewAnswer(`${HUMAN_REVIEW_ANSWERS.iterate}${QUESTION_NOTES_SEPARATOR}${notes}`)).toEqual({
      verdict: "iterate",
      comment: "crop is off",
    });
    // Images with no words still carry the verdict, and no comment.
    const bare = notesWithImages(undefined, ["/x/a.png"]);
    expect(parseHumanReviewAnswer(`${HUMAN_REVIEW_ANSWERS.approve}${QUESTION_NOTES_SEPARATOR}${bare}`)).toEqual({
      verdict: "approve",
    });
    expect(stripAnswerImages("no images here")).toBe("no images here");
    expect(notesWithImages("same", [])).toBe("same");
  });

  it("returns null when there is no answer at all", () => {
    expect(parseHumanReviewAnswer(undefined)).toBeNull();
    expect(parseHumanReviewAnswer("   ")).toBeNull();
  });
});

describe("readHumanReview", () => {
  const review = { title: "T", summary: "S", screenshots: [], previewUrl: "http://localhost:5173" };

  it("returns the payload of a review card and null for a plain question", () => {
    // A row written before artifacts could ride a review still parses, with none.
    expect(readHumanReview({ questions: [], review })).toEqual({ ...review, artifacts: [] });
    expect(readHumanReview({ questions: [] })).toBeNull();
  });

  it("carries attached artifacts and drops a review whose artifact ref is malformed", () => {
    const artifacts = [{ id: "a1", version: 2, title: "Pricing", type: "html" }];
    expect(readHumanReview({ review: { ...review, artifacts } })?.artifacts).toEqual(artifacts);
    expect(readHumanReview({ review: { ...review, artifacts: [{ id: "a1", version: 0 }] } })).toBeNull();
  });

  it("rejects a non-http link, which would otherwise land in an href", () => {
    expect(readHumanReview({ review: { ...review, previewUrl: "javascript:alert(1)" } })).toBeNull();
  });
});
