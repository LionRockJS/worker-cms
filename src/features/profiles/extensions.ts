// The profiles feature's implementation of core's family sign-in hook. With
// it registered, a provider sign-in to a family account reaches the member
// chooser instead of being refused.

import { registerCoreExtensions } from '../../core/extensions';
import { startProfileChooser } from './chooser';

registerCoreExtensions({
  profileSignIn: (c, account) => startProfileChooser(c, account),
});
