#import <AppKit/AppKit.h>
#import <AVFoundation/AVFoundation.h>

@interface SherlockCameraStart : NSObject
@property(atomic) BOOL cancelled;
- (void)run:(AVCaptureSession *)session;
@end

// Keep the preview entirely native. Only the preview layer consumes camera data.
@interface SherlockMirror : NSPanel <NSWindowDelegate>
@property(nonatomic, strong) SherlockCameraStart *startup;
@property(nonatomic, strong) AVCaptureSession *session;
@property(nonatomic, strong) NSTextField *status;
@property(nonatomic, strong) AVCaptureVideoPreviewLayer *preview;
@end

static SherlockMirror *mirror;
static dispatch_queue_t captureQueue;

static void showCameraStatus(AVCaptureSession *session, NSString *message) {
    dispatch_async(dispatch_get_main_queue(), ^{
        if (mirror.session != session) return;
        mirror.preview.hidden = message != nil;
        mirror.status.hidden = message == nil;
        if (message) mirror.status.stringValue = message;
    });
}

static NSString *const unavailable = @"Camera unavailable. Close the preview and try again.";

@implementation SherlockCameraStart
- (void)run:(AVCaptureSession *)session {
    if (self.cancelled) return;
    [session startRunning];
    if (self.cancelled) [session stopRunning];
    else if (!session.running) showCameraStatus(session, unavailable);
}
@end

@implementation SherlockMirror
- (instancetype)init {
    self = [super initWithContentRect:NSMakeRect(0, 0, 640, 360)
                           styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable |
                                     NSWindowStyleMaskResizable
                             backing:NSBackingStoreBuffered defer:NO];
    if (!self) return nil;
    self.title = @"Sherlock · Camera";
    self.delegate = self;
    self.releasedWhenClosed = NO;
    self.hidesOnDeactivate = NO;
    self.level = NSFloatingWindowLevel;
    self.contentMinSize = NSMakeSize(360, 210);
    self.collectionBehavior = NSWindowCollectionBehaviorMoveToActiveSpace |
                              NSWindowCollectionBehaviorFullScreenAuxiliary;
    NSView *view = self.contentView;
    view.wantsLayer = YES;
    view.layer.backgroundColor = NSColor.blackColor.CGColor;
    self.status = [NSTextField wrappingLabelWithString:@"Starting camera…"];
    self.status.textColor = NSColor.whiteColor;
    self.status.alignment = NSTextAlignmentCenter;
    self.status.translatesAutoresizingMaskIntoConstraints = NO;
    [view addSubview:self.status];
    [NSLayoutConstraint activateConstraints:@[
        [self.status.centerXAnchor constraintEqualToAnchor:view.centerXAnchor],
        [self.status.centerYAnchor constraintEqualToAnchor:view.centerYAnchor],
        [self.status.widthAnchor constraintEqualToAnchor:view.widthAnchor multiplier:0.85],
    ]];
    [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(closeForHide:)
        name:NSApplicationWillHideNotification object:NSApp];
    [self center];
    return self;
}

- (void)cancelOperation:(id)sender { [self close]; }
- (void)closeForHide:(NSNotification *)note { [self close]; }

- (void)windowWillClose:(NSNotification *)note {
    self.startup.cancelled = YES;
    [NSNotificationCenter.defaultCenter removeObserver:self];
    mirror = nil;
    AVCaptureSession *session = self.session;
    if (session) dispatch_async(captureQueue, ^{ [session stopRunning]; });
}

- (void)cameraUnavailable:(NSNotification *)note {
    showCameraStatus(note.object, unavailable);
}

- (void)interruptionChanged:(NSNotification *)note {
    showCameraStatus(note.object, [note.name isEqual:AVCaptureSessionWasInterruptedNotification]
        ? @"Camera interrupted. Waiting for it to resume…" : nil);
}

- (void)startPreview {
    if (mirror != self) return;
    if ([AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeVideo] != AVAuthorizationStatusAuthorized) {
        self.status.stringValue = @"Allow Sherlock in System Settings → Privacy & Security → Camera, then reopen Camera.";
        return;
    }
    AVCaptureSession *session = [AVCaptureSession new];
    SherlockCameraStart *startup = [SherlockCameraStart new];
    self.startup = startup;
    self.session = session;
    dispatch_async(captureQueue, ^{
        if (startup.cancelled) return;
        AVCaptureDevice *device = [AVCaptureDevice defaultDeviceWithMediaType:AVMediaTypeVideo];
        AVCaptureDeviceInput *input = device ? [AVCaptureDeviceInput deviceInputWithDevice:device error:nil] : nil;
        if (!input || ![session canAddInput:input]) {
            showCameraStatus(session, unavailable);
            return;
        }
        [session addInput:input];
        dispatch_async(dispatch_get_main_queue(), ^{
            // Closing while permission or device discovery is pending cancels startup.
            if (mirror.session != session) return;
            mirror.preview = [AVCaptureVideoPreviewLayer layerWithSession:session];
            mirror.preview.videoGravity = AVLayerVideoGravityResizeAspect;
            AVCaptureConnection *connection = mirror.preview.connection;
            if (connection.isVideoMirroringSupported) {
                connection.automaticallyAdjustsVideoMirroring = NO;
                connection.videoMirrored = YES;
            }
            mirror.preview.frame = mirror.contentView.bounds;
            mirror.preview.autoresizingMask = kCALayerWidthSizable | kCALayerHeightSizable;
            [mirror.contentView.layer addSublayer:mirror.preview];
            mirror.status.hidden = YES;
            [NSNotificationCenter.defaultCenter addObserver:mirror selector:@selector(cameraUnavailable:)
                name:AVCaptureSessionRuntimeErrorNotification object:session];
            for (NSString *name in @[AVCaptureSessionWasInterruptedNotification,
                                     AVCaptureSessionInterruptionEndedNotification]) {
                [NSNotificationCenter.defaultCenter addObserver:mirror selector:@selector(interruptionChanged:)
                    name:name object:session];
            }
            dispatch_async(captureQueue, ^{ [startup run:session]; });
        });
    });
}
@end

void sherlock_show_camera(void) {
    if (!captureQueue) captureQueue = dispatch_queue_create("sherlock.camera", DISPATCH_QUEUE_SERIAL);
    [NSApp activateIgnoringOtherApps:YES];
    if (mirror) {
        [mirror makeKeyAndOrderFront:nil];
        return;
    }
    SherlockMirror *panel = [SherlockMirror new];
    mirror = panel;
    [panel makeKeyAndOrderFront:nil];
    if ([AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeVideo] == AVAuthorizationStatusNotDetermined) {
        __weak SherlockMirror *pendingPanel = panel;
        [AVCaptureDevice requestAccessForMediaType:AVMediaTypeVideo completionHandler:^(BOOL granted) {
            dispatch_async(dispatch_get_main_queue(), ^{ [pendingPanel startPreview]; });
        }];
    } else {
        [panel startPreview];
    }
}
