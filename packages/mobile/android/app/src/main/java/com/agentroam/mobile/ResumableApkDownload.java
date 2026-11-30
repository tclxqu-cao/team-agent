package com.agentroam.mobile;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Locale;
import java.util.function.IntConsumer;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

final class ResumableApkDownload {
    private static final long MAX_BYTES = 512L * 1024 * 1024;
    private static final int ATTEMPTS = 3;
    private static final Pattern RANGE = Pattern.compile("bytes (\\d+)-(\\d+)/(\\d+)");

    interface ConnectionFactory {
        HttpURLConnection open(long offset) throws IOException;
    }

    private ResumableApkDownload() {}

    static void download(File partial, String sha256, ConnectionFactory open, IntConsumer progress) throws IOException {
        try {
            for (int attempt = 1; ; attempt++) {
                try {
                    transfer(partial, open, progress);
                    break;
                } catch (IOException error) {
                    if (error instanceof InvalidApk || attempt == ATTEMPTS) throw error;
                }
            }
            verifyDigest(partial, sha256);
        } catch (InvalidApk error) {
            partial.delete();
            throw error;
        } catch (IOException error) {
            if (partial.length() > 0) throw new IOException("下载中断，已保留进度，点击重试继续下载。", error);
            throw error;
        }
    }

    private static void transfer(File partial, ConnectionFactory open, IntConsumer progress) throws IOException {
        long offset = partial.length();
        if (offset > MAX_BYTES) throw new InvalidApk("APK 大小异常");
        HttpURLConnection connection = open.open(offset);
        try {
            int status = connection.getResponseCode();
            String contentRange = connection.getHeaderField("Content-Range");
            if (status == 416 && offset > 0) {
                if (("bytes */" + offset).equals(contentRange)) return;
                if (!partial.delete()) throw new InvalidApk("无法清除未完成的 APK");
                throw new IOException("APK 下载范围已变化");
            }
            long length = connection.getContentLengthLong();
            long size;
            if (status == HttpURLConnection.HTTP_PARTIAL) {
                Matcher range = RANGE.matcher(contentRange == null ? "" : contentRange);
                String encoding = connection.getContentEncoding();
                if (offset == 0 || !range.matches() || (encoding != null && !"identity".equalsIgnoreCase(encoding))) {
                    throw new InvalidApk("APK 续传范围异常");
                }
                try {
                    size = Long.parseLong(range.group(3));
                    if (Long.parseLong(range.group(1)) != offset || Long.parseLong(range.group(2)) != size - 1
                        || size <= offset || (length >= 0 && length != size - offset)) {
                        throw new InvalidApk("APK 续传范围异常");
                    }
                } catch (NumberFormatException error) {
                    throw new InvalidApk("APK 续传范围异常");
                }
            } else if (status == HttpURLConnection.HTTP_OK) {
                offset = 0;
                size = length;
            } else {
                throw new IOException("APK 下载失败 (HTTP " + status + ")");
            }
            if (size > MAX_BYTES || size == 0) throw new InvalidApk("APK 大小异常");
            try (InputStream input = connection.getInputStream(); FileOutputStream output = new FileOutputStream(partial, offset > 0)) {
                byte[] buffer = new byte[64 * 1024];
                long downloaded = offset;
                int previous = percent(downloaded, size);
                progress.accept(previous);
                for (int count; (count = input.read(buffer)) != -1;) {
                    downloaded += count;
                    if (downloaded > (size < 0 ? MAX_BYTES : size)) throw new InvalidApk("APK 大小异常");
                    output.write(buffer, 0, count);
                    int current = percent(downloaded, size);
                    if (current > previous) {
                        previous = current;
                        progress.accept(current);
                    }
                }
                if (size >= 0 && downloaded != size) throw new IOException("APK 下载不完整");
            }
        } finally {
            connection.disconnect();
        }
    }

    private static int percent(long bytes, long total) {
        return total > 0 ? (int) Math.min(99, bytes * 100 / total) : 0;
    }

    private static void verifyDigest(File partial, String expected) throws IOException {
        MessageDigest digest;
        try {
            digest = MessageDigest.getInstance("SHA-256");
        } catch (NoSuchAlgorithmException error) {
            throw new IOException("无法校验 APK 摘要", error);
        }
        try (InputStream input = new FileInputStream(partial)) {
            byte[] buffer = new byte[64 * 1024];
            for (int count; (count = input.read(buffer)) != -1;) digest.update(buffer, 0, count);
        }
        StringBuilder actual = new StringBuilder(64);
        for (byte value : digest.digest()) actual.append(String.format(Locale.ROOT, "%02x", value & 0xff));
        if (!expected.contentEquals(actual)) throw new InvalidApk("APK 校验失败");
    }

    private static final class InvalidApk extends IOException {
        InvalidApk(String message) { super(message); }
    }
}
