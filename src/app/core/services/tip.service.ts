import { Injectable } from '@angular/core';
import { tipOptions } from '../model/tip.model';

@Injectable({
  providedIn: 'root'
})
export class TipService {

  list: tipOptions[] = []

  show(options: tipOptions) {
    if (this.list.some(tip => tip.message === options.message
      && tip.type === options.type && tip.url === options.url)) return;
    this.list.push(options);
  }

  hide(tip: tipOptions) {
    this.list = this.list.filter(item => item !== tip);
  }
}
