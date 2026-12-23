import { createPiece, PieceCategory } from '@activepieces/pieces-framework';
import { appportAuth } from './lib/auth';
import { checkOutcome } from './lib/actions/check-outcome';
import { describeApplication } from './lib/actions/describe-application';
import { invokeCapability } from './lib/actions/invoke-capability';
import { readCapability } from './lib/actions/read-capability';
import { eventDelivered } from './lib/triggers/event-delivered';
import { newEvent } from './lib/triggers/new-event';

export const appport = createPiece({
  displayName: 'AppPort',
  description: 'Use the capabilities and events of any application, service or device that speaks the AppPort protocol',
  minimumSupportedRelease: '0.86.4',
  logoUrl: 'https://cdn.activepieces.com/pieces/appport.png',
  categories: [PieceCategory.DEVELOPER_TOOLS, PieceCategory.UNIVERSAL_AI],
  auth: appportAuth,
  authors: ['rkendel1'],
  actions: [readCapability, invokeCapability, checkOutcome, describeApplication],
  triggers: [newEvent, eventDelivered],
});
