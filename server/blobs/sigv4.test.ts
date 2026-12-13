import { describe, expect, it } from "vitest";
import { EMPTY_SHA256, presignUrl, signHeaders } from "./sigv4";

// The worked examples in AWS's "Signature Version 4" documentation for S3 (examplebucket, 24 May 2013).
const credentials = { accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", region: "us-east-1" };
const date = new Date("2013-05-24T00:00:00Z");

describe("AWS Signature Version 4", () => {
  it("presigns a GET exactly as AWS's query-string example does", () => {
    const url = presignUrl({
      method: "GET",
      url: new URL("https://examplebucket.s3.amazonaws.com/test.txt"),
      expiresInSeconds: 86400,
      date,
      credentials,
    });
    expect(url).toBe(
      "https://examplebucket.s3.amazonaws.com/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256" +
        "&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20130524T000000Z" +
        "&X-Amz-Expires=86400&X-Amz-SignedHeaders=host&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404",
    );
  });

  it("signs request headers exactly as AWS's GET-with-range example does", () => {
    const headers = signHeaders({
      method: "GET",
      url: new URL("https://examplebucket.s3.amazonaws.com/test.txt"),
      headers: { range: "bytes=0-9" },
      payloadHash: EMPTY_SHA256,
      date,
      credentials,
    });
    expect(headers.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request," +
        "SignedHeaders=host;range;x-amz-content-sha256;x-amz-date," +
        "Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
    );
    expect(headers["x-amz-date"]).toBe("20130524T000000Z");
    expect(headers["x-amz-content-sha256"]).toBe(EMPTY_SHA256);
  });

  it("signs request headers exactly as AWS's PUT example does", () => {
    const headers = signHeaders({
      method: "PUT",
      url: new URL("https://examplebucket.s3.amazonaws.com/test$file.text"),
      headers: { date: "Fri, 24 May 2013 00:00:00 GMT", "x-amz-storage-class": "REDUCED_REDUNDANCY" },
      payloadHash: "44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072",
      date,
      credentials,
    });
    expect(headers.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request," +
        "SignedHeaders=date;host;x-amz-content-sha256;x-amz-date;x-amz-storage-class," +
        "Signature=98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd",
    );
  });

  it("signs the headers it is given into a presigned URL, and the signature is the last parameter", () => {
    const url = presignUrl({
      method: "PUT",
      url: new URL("http://127.0.0.1:9000/bucket/ws/abc"),
      headers: { "content-length": "12", "x-amz-checksum-sha256": "abc=" },
      expiresInSeconds: 300,
      date,
      credentials,
    });
    const params = new URL(url).searchParams;
    expect(params.get("X-Amz-SignedHeaders")).toBe("content-length;host;x-amz-checksum-sha256");
    expect([...params.keys()].at(-1)).toBe("X-Amz-Signature");
    expect(url.startsWith("http://127.0.0.1:9000/bucket/ws/abc?")).toBe(true);
  });

  it("signs host once when the caller also passes a Host header, and the URL's host wins", () => {
    const plain = presignUrl({ method: "GET", url: new URL("https://examplebucket.s3.amazonaws.com/test.txt"), expiresInSeconds: 86400, date, credentials });
    const withHost = presignUrl({
      method: "GET",
      url: new URL("https://examplebucket.s3.amazonaws.com/test.txt"),
      headers: { Host: "elsewhere.example.com" },
      expiresInSeconds: 86400,
      date,
      credentials,
    });
    expect(new URL(withHost).searchParams.get("X-Amz-SignedHeaders")).toBe("host");
    expect(withHost).toBe(plain);
  });
});
