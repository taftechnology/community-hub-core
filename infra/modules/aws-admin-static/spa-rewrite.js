function handler(event) {
  var request = event.request;
  var uri = request.uri;
  if (uri === "/" || uri.indexOf("/assets/") === 0) {
    return request;
  }
  var last = uri.substring(uri.lastIndexOf("/") + 1);
  if (last.indexOf(".") !== -1 || last.toLowerCase().indexOf("%2e") !== -1) {
    return request;
  }
  request.uri = "/index.html";
  return request;
}
