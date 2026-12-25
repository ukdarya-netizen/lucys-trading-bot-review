import { Router, type IRouter } from "express";
import healthRouter from "./health";
import journalRouter from "./journal";
import meRouter from "./me";
import subscribersRouter from "./subscribers";
import executorRouter from "./executor";

const router: IRouter = Router();

router.use(healthRouter);
router.use(meRouter);
router.use(subscribersRouter);
router.use(journalRouter);
router.use(executorRouter);

export default router;
