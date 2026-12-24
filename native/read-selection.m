#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>

// Use only read-only accessibility attributes. Never simulate Copy or inspect the pasteboard.
static id attribute(AXUIElementRef element, CFStringRef name) {
    CFTypeRef value = NULL;
    if (AXUIElementCopyAttributeValue(element, name, &value) != kAXErrorSuccess) return nil;
    return CFBridgingRelease(value);
}

static NSString *selectedText(AXUIElementRef element) {
    if ([attribute(element, kAXSubroleAttribute) isEqual:@"AXSecureTextField"]) return nil;
    id text = attribute(element, kAXSelectedTextAttribute);
    if ([text isKindOfClass:NSString.class]) return text;

    // Some editors only expose the selected range. Read just that range.
    id range = attribute(element, kAXSelectedTextRangeAttribute);
    if (!range || CFGetTypeID((__bridge CFTypeRef)range) != AXValueGetTypeID()) return nil;
    CFRange bounds;
    if (!AXValueGetValue((__bridge AXValueRef)range, kAXValueCFRangeType, &bounds) ||
        bounds.location < 0 || bounds.length <= 0) return nil;

    CFTypeRef string = NULL;
    if (AXUIElementCopyParameterizedAttributeValue(element, kAXStringForRangeParameterizedAttribute,
            (__bridge CFTypeRef)range, &string) != kAXErrorSuccess) return nil;
    id result = CFBridgingRelease(string);
    return [result isKindOfClass:NSString.class] ? result : nil;
}

static NSRunningApplication *sourceApp(NSString *path) {
    NSWorkspace *workspace = NSWorkspace.sharedWorkspace;
    NSRunningApplication *front = workspace.frontmostApplication;
    if ([front.bundleURL.path isEqualToString:path]) return front;

    // Raycast may have focus while its API reports the originating app.
    if (![front.bundleIdentifier isEqualToString:@"com.raycast.macos"]) return nil;
    NSRunningApplication *match = nil;
    for (NSRunningApplication *app in workspace.runningApplications) {
        if (![app.bundleURL.path isEqualToString:path]) continue;
        if (match) return nil;
        match = app;
    }
    return match;
}

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        if (argc != 2 || !AXIsProcessTrusted()) return 0;
        NSRunningApplication *target = sourceApp([NSString stringWithUTF8String:argv[1]]);
        if (!target || target.processIdentifier <= 0) return 0;
        AXUIElementRef app = AXUIElementCreateApplication(target.processIdentifier);
        if (!app) return 0;
        AXUIElementSetMessagingTimeout(app, 0.25);
        id focus = attribute(app, kAXFocusedUIElementAttribute);
        CFRelease(app);
        if (!focus || CFGetTypeID((__bridge CFTypeRef)focus) != AXUIElementGetTypeID()) return 0;
        AXUIElementRef element = (__bridge AXUIElementRef)focus;
        AXUIElementSetMessagingTimeout(element, 0.25);
        NSString *text = selectedText(element);
        if (text.length) {
            NSData *bytes = [text dataUsingEncoding:NSUTF8StringEncoding];
            [NSFileHandle.fileHandleWithStandardOutput writeData:bytes];
        }
    }
    return 0;
}
