package com.agentroam.mobile;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public class ResumableApkDownloadTest {
    private static final String SHA256 = "9c0d294c05fc1d88d698034609bb81c0c69196327594e4c69d2915c80fd9850c";

    @Rule public TemporaryFolder folder = new TemporaryFolder();

    @Test public void resumesAfterTruncatedResponse() throws IOException {
        File partial = new File(folder.getRoot(), "update.part");
        List<Long> offsets = new ArrayList<>();
        ResumableApkDownload.download(partial, SHA256, offset -> {
            offsets.add(offset);
            return offset == 0 ? new Response(200, null, 9, "inst") : new Response(206, "bytes 4-8/9", 5, "aller");
        }, progress -> {});
        assertEquals(Arrays.asList(0L, 4L), offsets);
        assertEquals("installer", new String(Files.readAllBytes(partial.toPath()), StandardCharsets.UTF_8));
    }

    @Test public void retainsPrefixAcrossFailedAttemptsAndDownloadsOnlyTheRemainderLater() throws IOException {
        File partial = new File(folder.getRoot(), "update.part");
        try {
            ResumableApkDownload.download(partial, SHA256, offset -> {
                if (offset == 0) return new Response(200, null, 9, "inst");
                throw new IOException("offline");
            }, progress -> {});
            fail("download should fail while offline");
        } catch (IOException error) {
            assertTrue(error.getMessage().contains("已保留进度"));
        }
        assertEquals(4L, partial.length());
        ResumableApkDownload.download(partial, SHA256, offset -> {
            assertEquals(4L, offset);
            return new Response(206, "bytes 4-8/9", 5, "aller");
        }, progress -> {});
        assertEquals("installer", new String(Files.readAllBytes(partial.toPath()), StandardCharsets.UTF_8));
    }

    @Test public void discardsMismatchedRangeAndFailsClosed() throws IOException {
        File partial = folder.newFile("update.part");
        Files.write(partial.toPath(), "inst".getBytes(StandardCharsets.UTF_8));
        try {
            ResumableApkDownload.download(partial, SHA256, offset -> new Response(206, "bytes 3-8/9", 6, "taller"), progress -> {});
            fail("mismatched range was accepted");
        } catch (IOException error) {
            assertEquals("APK 续传范围异常", error.getMessage());
        }
        assertFalse(partial.exists());
    }

    @Test public void replacesThePrefixWhenServerReturnsTheWholeFile() throws IOException {
        File partial = folder.newFile("update.part");
        Files.write(partial.toPath(), "inst".getBytes(StandardCharsets.UTF_8));
        ResumableApkDownload.download(partial, SHA256, offset -> {
            assertEquals(4L, offset);
            return new Response(200, null, 9, "installer");
        }, progress -> {});
        assertEquals("installer", new String(Files.readAllBytes(partial.toPath()), StandardCharsets.UTF_8));
    }

    private static final class Response extends HttpURLConnection {
        private final int status;
        private final String range;
        private final long length;
        private final byte[] bytes;

        Response(int status, String range, long length, String body) {
            super(null);
            this.status = status;
            this.range = range;
            this.length = length;
            bytes = body.getBytes(StandardCharsets.UTF_8);
        }

        @Override public int getResponseCode() { return status; }
        @Override public String getHeaderField(String name) { return "Content-Range".equals(name) ? range : null; }
        @Override public long getContentLengthLong() { return length; }
        @Override public InputStream getInputStream() { return new ByteArrayInputStream(bytes); }
        @Override public void connect() {}
        @Override public void disconnect() {}
        @Override public boolean usingProxy() { return false; }
    }
}
