import '@angular/compiler';
import { ɵresolveComponentResources as resolveResources } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { BrowserTestingModule, platformBrowserTesting } from '@angular/platform-browser/testing';
import { beforeEach } from 'vitest';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
TestBed.initTestEnvironment(BrowserTestingModule, platformBrowserTesting());
beforeEach(async () => {
  TestBed.resetTestingModule();
  await resolveResources(async url => {
    if (url === './feedback.component.scss') return '';
    if (url === './feedback.component.html') return readFile(resolve(process.cwd(), 'src/app/sections/feedback/feedback.component.html'), 'utf8');
    throw new Error(`Unexpected component resource: ${url}`);
  });
});
