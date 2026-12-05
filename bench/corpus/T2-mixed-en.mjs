// T2: English email with one or two errors from each of the common categories.
export default {
  id: "T2",
  name: "mixed-en",
  language: "en",
  subject: "Quarterly report",
  body: `Hi Sam,

I hope you are doing well. I wanted to let you know that teh report is ready, and I will send it on monday. Please tell me if you recieve it without problems.

We should also check the the budget before the meeting. I think there going to ask about the numbers, and its important that we are prepared. The new layout is better then the old one. However I think we should wait for the final figures. Tom said he go to the client on Friday, and he will bring a apple pie for the team.

Best regards,
Alex`,
  key: [
    { original: "teh", before: "that ", fixes: ["the"], category: "spelling" },
    { original: "monday", before: "on ", fixes: ["Monday"], category: "spelling" },
    { original: "recieve", before: "you ", fixes: ["receive"], category: "spelling" },
    { original: "the the", before: "check ", fixes: ["the"], category: "grammar" },
    { original: "there going", before: "I think ", fixes: ["they're going"], category: "grammar" },
    { original: "its important", before: "and ", fixes: ["it's important"], category: "grammar" },
    { original: "better then", before: "is ", fixes: ["better than"], category: "grammar" },
    { original: "However I", before: "one. ", fixes: ["However, I"], category: "grammar" },
    { original: "he go", before: "said ", fixes: ["he goes", "he is going", "he's going", "he will go"], category: "grammar" },
    { original: "a apple", before: "bring ", fixes: ["an apple"], category: "grammar" },
  ],
};
