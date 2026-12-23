import { inject } from '@angular/core';
import { CanActivateFn } from '@angular/router';
import { filter, take } from 'rxjs';
import { DataService } from '../services/data.service';

// These pages check the account on entry. Wait for the initial storage read
// (including an empty result) and leave their existing login decisions intact.
export const waitForAuthRestore: CanActivateFn = () =>
  inject(DataService).authRestoreCompleted.pipe(filter(Boolean), take(1));
