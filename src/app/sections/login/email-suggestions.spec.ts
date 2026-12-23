import { describe, expect, it } from 'vitest';
import { emailSuggestions } from './email-suggestions';

describe('emailSuggestions', () => {
  it('suggests complete addresses in menu order with or without a trailing @', () => {
    const expected = [
      'qqa@qq.com', 'qqa@163.com', 'qqa@sina.com', 'qqa@hotmail.com', 'qqa@gmail.com',
      'qqa@sohu.com', 'qqa@139.com', 'qqa@yeah.net', 'qqa@sina.cn', 'qqa@126.com',
      'qqa@outlook.com', 'qqa@icloud.com', 'qqa@foxmail.com', 'qqa@aily.pro',
    ];
    expect(emailSuggestions('qqa')).toEqual(expected);
    expect(emailSuggestions('qqa@')).toEqual(expected);
  });

  it('filters only the domain, preserving the username, dots and plus tags', () => {
    expect(emailSuggestions('Me.Test+Tag@SiNa.C')).toEqual([
      'Me.Test+Tag@sina.com', 'Me.Test+Tag@sina.cn',
    ]);
    expect(emailSuggestions('A@G')).toEqual(['A@gmail.com']);
    expect(emailSuggestions('12345@1')).toEqual(['12345@163.com', '12345@139.com', '12345@126.com']);
  });

  it.each(['u@QQ.COM', 'u@sina.cn', 'u@aily.pro', 'u@private.example', 'u@gmails'])(
    'offers no replacement for complete or unmatched domains in %s',
    value => expect(emailSuggestions(value)).toEqual([]),
  );

  it.each(['', ' ', '@', '@qq', 'a@@', 'a@b@c', 'ab cd', 'ab@ q', 'ab\n'])(
    'offers no suggestions for invalid input %s',
    value => expect(emailSuggestions(value)).toEqual([]),
  );
});
