// 行番号を、画面の行（\n 区切り）に揃える。Babel は単独の \r や U+2028/2029 も改行と数えるので、長さを変えずに置き換える
export const normalizeLineBreaks = (text) => text.replace(/\r(?!\n)/g, '\n').replace(/[\u2028\u2029]/g, ' ');
