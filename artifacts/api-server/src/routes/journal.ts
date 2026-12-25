import { getAuth } from "@clerk/express";
import { Router, type IRouter } from "express";
import { GetJournalAccessResponse } from "@workspace/api-zod";
import { requireJournalOwner, requireJournalSession } from "../middlewares/journalAccess";

const router: IRouter = Router();

router.use("/journal", requireJournalSession);

// Whether the signed-in user is the owner (the site picks the owner or the subscriber view).
router.get("/journal/access", (req, res) => {
  const configured = Boolean(process.env.JOURNAL_OWNER_USER_ID);
  res.setHeader("Cache-Control", "no-store");
  res.json(GetJournalAccessResponse.parse({
    configured,
    authorized: configured && getAuth(req).userId === process.env.JOURNAL_OWNER_USER_ID,
  }));
});

// Every other /journal route is the owner's only.
router.use("/journal", requireJournalOwner);

export default router;
