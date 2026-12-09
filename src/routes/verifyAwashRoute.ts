import { Router, Request, Response } from 'express';
import { verifyAwash } from '../services/verifyAwash';
import { isAwashReference } from '../utils/awashReference';
import logger from '../utils/logger';

const router = Router();

async function handle(link: unknown, res: Response): Promise<void> {
    if (!link || typeof link !== 'string') {
        res.status(400).json({ success: false, error: 'Missing or invalid link: the Awash receipt link is required.' });
        return;
    }
    if (!isAwashReference(link)) {
        res.status(400).json({
            success: false,
            error: 'Invalid Awash receipt link. Expected https://awashpay.awashbank.com:8225/<token>.',
        });
        return;
    }

    try {
        const result = await verifyAwash(link);
        if (!result.success) {
            res.status(result.statusCode ?? 422).json({ success: false, error: result.error });
            return;
        }
        // Keep the envelope single-level: { success, data: { ...fields } }.
        const { success: _success, ...data } = result;
        res.json({ success: true, data });
    } catch (error) {
        logger.error('❌ Error in Awash verification route:', error);
        res.status(500).json({ success: false, error: 'Internal server error during verification' });
    }
}

/** POST /verify-awash  Body: { link: string } */
router.post('/', (req: Request, res: Response) => handle(req.body?.link, res));

/** GET /verify-awash?link=<receipt link> */
router.get('/', (req: Request, res: Response) => handle(req.query.link, res));

export default router;
